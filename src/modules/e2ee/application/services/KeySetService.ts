import { createHash, timingSafeEqual } from "node:crypto"
import { E2EE_ERRORS, type E2eeErrorCode, type E2eeSetupInput } from "@/shared/schemas/e2ee"
import {
  ACCOUNT_SLOT,
  RECOVERY_SLOT,
  passkeySlot,
  type KeySet,
  type KeySetRepository,
  type LockedKeySet,
  type NewKeyWrap,
  type StoredKeyWrap,
} from "../../domain/repositories/KeySetRepository"

/** 鍵の操作を断る理由。message は符号だけで、値・鍵は含めない */
export class E2eeError extends Error {
  constructor(readonly code: E2eeErrorCode) {
    super(code)
    this.name = "E2eeError"
  }
}

type ActiveKeySet = KeySet & { authKeyHash: string }

/** 端末に返す鍵の組。authKey のハッシュは返さない */
export interface KeySetView extends Omit<KeySet, "authKeyHash" | "resetCancelledAt"> {
  /** 鍵の準備が済んでいるか。false なら、この generation で準備する（作り直しの後） */
  ready: boolean
  wraps: StoredKeyWrap[]
}

/** 32 バイトのハッシュ（base64url）を定数時間で比べる */
function isSameHash(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a, "base64url"), Buffer.from(b, "base64url")]
  return x.length === y.length && timingSafeEqual(x, y)
}

function hashAuthKey(authKey: string): string {
  return createHash("sha256").update(Buffer.from(authKey, "base64url")).digest("base64url")
}

function requireKeys(locked: LockedKeySet): ActiveKeySet {
  const { keySet } = locked
  if (!keySet || keySet.authKeyHash === null) throw new E2eeError(E2EE_ERRORS.noKeys)
  return { ...keySet, authKeyHash: keySet.authKeyHash }
}

/** 包みを変えてよいか（鍵を持つことの証し）を、ロックの中で確かめる */
function requireAuthKey(locked: LockedKeySet, authKey: string): ActiveKeySet {
  const keySet = requireKeys(locked)
  if (!isSameHash(hashAuthKey(authKey), keySet.authKeyHash)) throw new E2eeError(E2EE_ERRORS.authKeyInvalid)
  return keySet
}

export interface KeySetServiceDeps {
  repository: KeySetRepository
  /** 新しく暗号化を始めてよいか（環境変数 E2EE_START_ENCRYPTION が off でない） */
  canStartEncryption: () => boolean
  now?: () => Date
}

/**
 * 利用者の個人の鍵の組と包みの出し入れ（#299 の段階 1）。userId はどれもログイン中の本人のもの。
 * サーバーは包みの中身を確かめられないので、包みの変更は authKey を示した要求だけを受け付ける（design-recovery.md）
 */
export class KeySetService {
  private readonly now: () => Date

  constructor(private readonly deps: KeySetServiceDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  async getKeySet(userId: string): Promise<KeySetView | null> {
    const found = await this.deps.repository.find(userId)
    if (!found) return null
    const { generation, authKeyHash, createdAt, encryptionStartedAt, migratedAt, resetRequestedAt, resetExecuteAfter } =
      found.keySet
    return {
      generation,
      ready: authKeyHash !== null,
      createdAt,
      encryptionStartedAt,
      migratedAt,
      resetRequestedAt,
      resetExecuteAfter,
      wraps: found.wraps,
    }
  }

  /**
   * 鍵の準備。鍵の組とすべての包みを 1 つのトランザクションで入れる。先に鍵の組があれば E2EE_KEYS_EXIST で断る。
   * 応答を受け取れなかった端末が同じ内容を送り直したときは成功を返す（使える復旧キーを、端末が捨てさせないように）
   */
  async setup(userId: string, input: E2eeSetupInput): Promise<{ generation: number }> {
    return this.deps.repository.withLock(userId, { create: true }, async (locked) => {
      const keySet = locked.keySet
      if (!keySet) throw new Error("鍵の組の行を作れませんでした")
      if (keySet.authKeyHash !== null) {
        const recovery = (await locked.activeWraps()).find((wrap) => wrap.kind === RECOVERY_SLOT.kind)
        if (isSameHash(keySet.authKeyHash, input.authKeyHash) && recovery?.wrapped === input.recoveryWrap) {
          return { generation: keySet.generation }
        }
        throw new E2eeError(E2EE_ERRORS.keysExist)
      }
      if (keySet.generation !== input.generation) throw new E2eeError(E2EE_ERRORS.keyOutdated)

      await locked.activate(input.authKeyHash, this.now())
      await this.insertNew(locked, { ...RECOVERY_SLOT, targetVersion: keySet.generation, wrapped: input.recoveryWrap })
      await this.insertNew(locked, { ...ACCOUNT_SLOT, targetVersion: keySet.generation, wrapped: input.accountWrap })
      for (const { credentialId, wrapped } of input.passkeyWraps) {
        await this.insertPasskeyWrap(locked, credentialId, keySet.generation, wrapped)
      }
      return { generation: keySet.generation }
    })
  }

  /**
   * パスキーの包みを足す。包みのあるパスキーは断る（上書きしない）。
   * onAuthorized は authKey が合った後・書く前に呼ぶ（回数の上限。投げれば何も変えない）
   */
  async addPasskeyWrap(
    userId: string,
    { authKey, credentialId, wrapped }: { authKey: string; credentialId: string; wrapped: string },
    onAuthorized: () => Promise<void>
  ): Promise<void> {
    await this.deps.repository.withLock(userId, { create: false }, async (locked) => {
      const keySet = requireAuthKey(locked, authKey)
      await onAuthorized()
      await this.insertPasskeyWrap(locked, credentialId, keySet.generation, wrapped)
    })
  }

  /**
   * 復旧キーの包みを差し替える。消していない包みは同じ組に 1 つだけ（一意の索引）なので、古い包みの論理削除を先に流す。
   * 1 つのトランザクションなので、新しい包みを入れられなければ古い包みも残る。onAuthorized は addPasskeyWrap と同じ
   */
  async replaceRecovery(
    userId: string,
    { authKey, wrapped }: { authKey: string; wrapped: string },
    onAuthorized: () => Promise<void>
  ): Promise<void> {
    await this.deps.repository.withLock(userId, { create: false }, async (locked) => {
      const keySet = requireAuthKey(locked, authKey)
      await onAuthorized()
      await locked.softDeleteWraps(RECOVERY_SLOT, this.now())
      await this.insertNew(locked, { ...RECOVERY_SLOT, targetVersion: keySet.generation, wrapped })
    })
  }

  /** パスキーの包みを論理削除する。復旧キーと account の包みは消せない（開けない鍵の組にしないため） */
  async deletePasskeyWrap(userId: string, { authKey, wrapId }: { authKey: string; wrapId: string }): Promise<void> {
    await this.deps.repository.withLock(userId, { create: false }, async (locked) => {
      requireAuthKey(locked, authKey)
      const wrap = (await locked.activeWraps()).find(({ id, kind }) => id === wrapId && kind === "passkey")
      if (!wrap) throw new E2eeError(E2EE_ERRORS.wrapNotFound)
      await locked.softDeleteWraps(wrap, this.now())
    })
  }

  /** 暗号化を始める。何度呼んでも最初の時刻のまま。スイッチが off でも、始めた利用者には成功を返す */
  async startEncryption(userId: string): Promise<{ encryptionStartedAt: Date }> {
    return this.deps.repository.withLock(userId, { create: false }, async (locked) => {
      const { encryptionStartedAt } = requireKeys(locked)
      if (encryptionStartedAt) return { encryptionStartedAt }
      if (!this.deps.canStartEncryption()) throw new E2eeError(E2EE_ERRORS.startEncryptionOff)
      const now = this.now()
      await locked.startEncryption(now)
      return { encryptionStartedAt: now }
    })
  }

  private async insertPasskeyWrap(locked: LockedKeySet, credentialId: string, targetVersion: number, wrapped: string) {
    if (!(await locked.holdOwnPasskey(credentialId))) throw new E2eeError(E2EE_ERRORS.passkeyNotFound)
    await this.insertNew(locked, { ...passkeySlot(credentialId), targetVersion, wrapped })
  }

  private async insertNew(locked: LockedKeySet, wrap: NewKeyWrap): Promise<void> {
    if (!(await locked.insertWrap(wrap))) throw new E2eeError(E2EE_ERRORS.wrapExists)
  }
}
