/** 利用者の個人の鍵の組（#299。design.md の D1）。サーバーは鍵を持たず、包みとハッシュだけを置く */
export interface KeySet {
  generation: number
  /** SHA-256(authKey)。NULL は鍵がまだない（作り直しの後で、次の準備の前） */
  authKeyHash: string | null
  createdAt: Date
  encryptionStartedAt: Date | null
  migratedAt: Date | null
  resetRequestedAt: Date | null
  resetExecuteAfter: Date | null
  resetCancelledAt: Date | null
}

export type KeyWrapKind = "passkey" | "recovery" | "account"
/** 包みの中身（account = アカウントの鍵、data = 個人のデータの鍵） */
export type KeyWrapTarget = "account" | "data"

/** サーバーに置く包みの、kind・ref・target の組 */
export interface KeyWrapSlot {
  kind: KeyWrapKind
  /** credentialId・`recovery`・`account` */
  ref: string
  target: KeyWrapTarget
}

export const RECOVERY_SLOT = { kind: "recovery", ref: "recovery", target: "account" } as const satisfies KeyWrapSlot
export const ACCOUNT_SLOT = { kind: "account", ref: "account", target: "data" } as const satisfies KeyWrapSlot
export function passkeySlot(credentialId: string): KeyWrapSlot {
  return { kind: "passkey", ref: credentialId, target: "account" }
}

export interface NewKeyWrap extends KeyWrapSlot {
  targetVersion: number
  wrapped: string
}

/** 論理削除されていない包み */
export interface StoredKeyWrap extends NewKeyWrap {
  id: string
  createdAt: Date
}

/**
 * 利用者の鍵の組の行をロックしたトランザクションの中でできること。
 * 同じ利用者の要求はここで順に並ぶ（design.md の D1「サーバーの順番」）
 */
export interface LockedKeySet {
  /** ロックした後の値。行がなければ null */
  readonly keySet: KeySet | null
  /** 論理削除されていない包み */
  activeWraps(): Promise<StoredKeyWrap[]>
  /** 鍵の組を使えるようにする（authKeyHash を入れる） */
  activate(authKeyHash: string, now: Date): Promise<void>
  /** 包みを足す。同じ種類・参照・中身・版の、消していない包みがあれば、何もせず false */
  insertWrap(wrap: NewKeyWrap): Promise<boolean>
  /** 消していない包みを論理削除し、件数を返す */
  softDeleteWraps(slot: Pick<KeyWrapSlot, "kind" | "ref">, now: Date): Promise<number>
  /** パスキーが本人のものか。トランザクションが終わるまで、そのパスキーの削除を待たせる */
  holdOwnPasskey(credentialId: string): Promise<boolean>
  /** 暗号化を始めた時刻を入れる */
  startEncryption(now: Date): Promise<void>
}

export interface KeySetRepository {
  /** 鍵の組と、論理削除されていない包みを、同じ時点で読む。行がなければ null */
  find(userId: string): Promise<{ keySet: KeySet; wraps: StoredKeyWrap[] } | null>
  /**
   * 1 つのトランザクションで鍵の組の行を `FOR UPDATE` で取り、work を動かす。work が投げれば全部戻る。
   * create なら、行がなければ先に作る（世代 1・鍵なし）
   */
  withLock<T>(userId: string, options: { create: boolean }, work: (locked: LockedKeySet) => Promise<T>): Promise<T>
}
