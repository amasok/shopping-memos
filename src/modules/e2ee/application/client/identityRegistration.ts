import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { RegisterIdentityInput } from "@/shared/schemas/groupKeys"
import {
  deriveAuthKey,
  generateIdentityKey,
  hashSecretValue,
  memberProof,
  type AccountKeyBytes,
  type DataKey,
  type ValueKey,
} from "../../domain/crypto"
import type { DeviceKeys } from "./deviceKeys"
import { openChain, wipe } from "./groupChain"
import { openIdentity, type MyWraps } from "./groupKeyring"
import type { OpenedKeys } from "./keyOperations"

/** グループの鍵を受け取るための、自分の公開鍵の登録（#300。design.md の D1） */

export interface IdentityApi {
  listMyWraps(): Promise<MyWraps>
  registerIdentity(input: RegisterIdentityInput): Promise<unknown>
}

/** 1 回の登録で送れる証しの数（registerIdentityInputSchema の上限） */
const MAX_MEMBER_PROOFS = 200

/** 持っているグループの鍵で、新しい公開鍵の証しを作る（次の鍵の入れ替えで除かれないように） */
async function createMemberProofs(
  dataKey: DataKey,
  userId: string,
  publicKey: string,
  groups: MyWraps["groups"]
): Promise<RegisterIdentityInput["memberProofs"]> {
  const proofs: RegisterIdentityInput["memberProofs"] = []
  for (const { groupId, chain } of groups) {
    if (proofs.length >= MAX_MEMBER_PROOFS) break
    const held = await openChain(dataKey, userId, groupId, chain)
    try {
      const newest = held.at(0)
      if (newest) proofs.push({ keyId: newest.keyId, memberProof: await memberProof(newest, userId, publicKey) })
    } finally {
      wipe(held)
    }
  }
  return proofs
}

async function registerOnce(
  api: IdentityApi,
  userId: string,
  key: ValueKey,
  accountKey: AccountKeyBytes
): Promise<void> {
  const { identity, groups } = await api.listMyWraps()
  if (identity && (await openIdentity(key, userId, identity))) return
  const { publicKey, wrappedPrivateKey, proof } = await generateIdentityKey(key.key, userId, key.version)
  await api.registerIdentity({
    authKey: await deriveAuthKey(accountKey, userId),
    generation: key.version,
    publicKey,
    wrappedPrivateKey,
    proofHash: await hashSecretValue(proof),
    previousPublicKey: identity?.generation === key.version ? identity.publicKey : null,
    memberProofs: await createMemberProofs(key.key, userId, publicKey, groups),
  })
}

/**
 * 公開鍵の組が、今の鍵で開けるように登録されていなければ、登録する。登録済みなら何もしない。
 * opened.accountKey は消さない（呼んだ側が消す）
 */
export async function prepareIdentity(api: IdentityApi, userId: string, opened: OpenedKeys): Promise<void> {
  const key = { version: opened.generation, key: opened.dataKey }
  try {
    await registerOnce(api, userId, key, opened.accountKey)
  } catch (error) {
    // ほかの端末が先に登録した。その公開鍵を開ければ、それを使う
    if (!(error instanceof Error) || error.message !== E2EE_ERRORS.identityChanged) throw error
    await registerOnce(api, userId, key, opened.accountKey)
  }
}

/**
 * 鍵を開いた直後に、画面を待たせずに登録する。できなければ、次に鍵を開いたときか、グループの画面でやり直す。
 * 呼んだ側がすぐにアカウントの鍵を消せるように、写しを使う。返すのは、登録できたか（失敗しても投げない）
 */
export function prepareIdentityInBackground(
  api: { groupKeys: IdentityApi },
  userId: string,
  opened: OpenedKeys
): Promise<boolean> {
  const accountKey = opened.accountKey.slice()
  return (async () => {
    try {
      await prepareIdentity(api.groupKeys, userId, { ...opened, accountKey })
      return true
    } catch {
      // エラーの中身は出さない（鍵の値が混ざらないように）
      return false
    } finally {
      accountKey.fill(0)
    }
  })()
}

/** パスキーで開けない端末に置いてあるアカウントの鍵で登録する。置いていない端末では何もしない（失敗しても投げない） */
export async function registerStoredIdentity(
  api: { groupKeys: IdentityApi },
  userId: string,
  keys: Pick<DeviceKeys, "openStored">
): Promise<void> {
  try {
    const opened = await keys.openStored(userId)
    if (!opened) return
    const done = prepareIdentityInBackground(api, userId, opened)
    opened.accountKey.fill(0)
    await done
  } catch {
    // 端末の鍵を読めなければ、次に鍵を開いたときに登録する
  }
}
