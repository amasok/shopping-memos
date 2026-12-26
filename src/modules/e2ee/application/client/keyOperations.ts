import type { E2eeSetupInput } from "@/shared/schemas/e2ee"
import {
  deriveAuthKey,
  derivePasskeyKek,
  deriveRecoveryKek,
  deriveWrapKey,
  E2eeCryptoError,
  generateAccountKey,
  generateDataKey,
  hashAuthKey,
  importAesKey,
  unwrapKeyBytes,
  wrapKeyBytes,
  type AccountKeyBytes,
  type DataKey,
  type DataKeyBytes,
  type SecretBytes,
  type WrappingKey,
} from "../../domain/crypto"
import {
  ACCOUNT_SLOT,
  RECOVERY_SLOT,
  passkeySlot,
  type KeyWrapSlot,
} from "../../domain/repositories/KeySetRepository"

/**
 * 端末での鍵の組の作成と解除（#299 の段階 2。design.md の D1・D2）。通信も保存もしない。
 * 返すアカウントの鍵（AK）は、受け取った側が使い終わったら fill(0) で消す
 */

/** パスキーと、その PRF の値 */
export interface PasskeyPrf {
  credentialId: string
  output: SecretBytes
}

/** サーバーの鍵の組のうち、解除に使う分 */
export interface KeySetWraps {
  generation: number
  wraps: readonly (KeyWrapSlot & { id: string; targetVersion: number; wrapped: string })[]
}

export interface OpenedKeys {
  generation: number
  /** アカウントの鍵。包みの変更と、パスキーで開けない端末に置くためだけに使い、メモリには残さない */
  accountKey: AccountKeyBytes
  /** 個人のデータの鍵（取り出せない） */
  dataKey: DataKey
}

function findWrap(keySet: KeySetWraps, slot: KeyWrapSlot) {
  return keySet.wraps.find(
    (wrap) =>
      wrap.kind === slot.kind &&
      wrap.ref === slot.ref &&
      wrap.target === slot.target &&
      wrap.targetVersion === keySet.generation
  )
}

/** そのパスキーで鍵を開くための包み（なければ undefined） */
export function passkeyWrapOf(keySet: KeySetWraps, credentialId: string) {
  return findWrap(keySet, passkeySlot(credentialId))
}

/** 鍵を開けるパスキーの credentialId */
export function openablePasskeys(keySet: KeySetWraps): string[] {
  return keySet.wraps
    .filter((wrap) => wrap.kind === "passkey" && wrap.targetVersion === keySet.generation)
    .map((wrap) => wrap.ref)
}

async function wrapAccountKey(
  kek: WrappingKey<"account">,
  slot: KeyWrapSlot,
  userId: string,
  generation: number,
  accountKey: AccountKeyBytes
): Promise<string> {
  return wrapKeyBytes(kek, { ...slot, userId, version: generation }, accountKey)
}

/** 復旧キーで包んだアカウントの鍵 */
export async function createRecoveryWrap(params: {
  userId: string
  generation: number
  accountKey: AccountKeyBytes
  recoverySecret: SecretBytes
}): Promise<string> {
  const kek = await deriveRecoveryKek(params.recoverySecret, params.userId)
  return wrapAccountKey(kek, RECOVERY_SLOT, params.userId, params.generation, params.accountKey)
}

/** パスキーの PRF で包んだアカウントの鍵 */
export async function createPasskeyWrap(params: {
  userId: string
  generation: number
  accountKey: AccountKeyBytes
  prf: PasskeyPrf
}): Promise<string> {
  // 消した後の値（全部 0）で包むと、誰でも開ける包みになる
  if (params.prf.output.every((byte) => byte === 0)) throw new Error("PRF output was already cleared")
  const kek = await derivePasskeyKek(params.prf.output, params.userId)
  return wrapAccountKey(kek, passkeySlot(params.prf.credentialId), params.userId, params.generation, params.accountKey)
}

/** 新しい鍵の組を作る。input（包みとハッシュだけ）をサーバーに送り、opened を端末に持つ */
export async function createKeySet(params: {
  userId: string
  generation: number
  recoverySecret: SecretBytes
  passkeys: readonly PasskeyPrf[]
}): Promise<{ input: E2eeSetupInput; opened: OpenedKeys }> {
  const { userId, generation, recoverySecret, passkeys } = params
  const accountKey = generateAccountKey()
  const rawDataKey = generateDataKey()
  try {
    const input: E2eeSetupInput = {
      generation,
      authKeyHash: await hashAuthKey(await deriveAuthKey(accountKey, userId)),
      recoveryWrap: await createRecoveryWrap({ userId, generation, accountKey, recoverySecret }),
      accountWrap: await wrapKeyBytes(
        await deriveWrapKey(accountKey, userId),
        { ...ACCOUNT_SLOT, userId, version: generation },
        rawDataKey
      ),
      passkeyWraps: await Promise.all(
        passkeys.map(async (prf) => ({
          credentialId: prf.credentialId,
          wrapped: await createPasskeyWrap({ userId, generation, accountKey, prf }),
        }))
      ),
    }
    return { input, opened: { generation, accountKey, dataKey: await importAesKey(rawDataKey) } }
  } catch (error) {
    accountKey.fill(0)
    throw error
  } finally {
    rawDataKey.fill(0)
  }
}

/**
 * アカウントの鍵で、個人のデータの鍵の生の値を得る。別の鍵で包み直すとき（外部のエージェントのトークン。#304）だけに使い、
 * 受け取った側が使い終わったら fill(0) で消す。鍵が合わなければ E2eeCryptoError
 */
export async function unwrapDataKey(
  userId: string,
  keySet: KeySetWraps,
  accountKey: AccountKeyBytes
): Promise<DataKeyBytes> {
  const wrap = findWrap(keySet, ACCOUNT_SLOT)
  if (!wrap) throw new E2eeCryptoError("version")
  return unwrapKeyBytes(
    await deriveWrapKey(accountKey, userId),
    { ...ACCOUNT_SLOT, userId, version: keySet.generation },
    wrap.wrapped
  )
}

/** 包みを 1 つ解いてアカウントの鍵を得て、それでデータの鍵まで開けることを確かめる。鍵が合わなければ null */
async function openWith(
  userId: string,
  keySet: KeySetWraps,
  slot: KeyWrapSlot,
  deriveKek: () => Promise<WrappingKey<"account">>
): Promise<OpenedKeys | null> {
  const wrap = findWrap(keySet, slot)
  if (!wrap || !findWrap(keySet, ACCOUNT_SLOT)) return null
  const { generation } = keySet
  let accountKey: AccountKeyBytes | null = null
  try {
    accountKey = await unwrapKeyBytes(await deriveKek(), { ...slot, userId, version: generation }, wrap.wrapped)
    const rawDataKey = await unwrapDataKey(userId, keySet, accountKey)
    const dataKey = await importAesKey(rawDataKey)
    rawDataKey.fill(0)
    return { generation, accountKey, dataKey }
  } catch (error) {
    accountKey?.fill(0)
    if (error instanceof E2eeCryptoError) return null
    throw error
  }
}

/** パスキーの PRF で開く。包みがない・解けないときは null */
export function openWithPasskey(userId: string, keySet: KeySetWraps, prf: PasskeyPrf): Promise<OpenedKeys | null> {
  return openWith(userId, keySet, passkeySlot(prf.credentialId), () => derivePasskeyKek(prf.output, userId))
}

/** 復旧キー（parseRecoveryKey の値）で開く。合わなければ null */
export function openWithRecoveryKey(userId: string, keySet: KeySetWraps, secret: SecretBytes): Promise<OpenedKeys | null> {
  return openWith(userId, keySet, RECOVERY_SLOT, () => deriveRecoveryKek(secret, userId))
}
