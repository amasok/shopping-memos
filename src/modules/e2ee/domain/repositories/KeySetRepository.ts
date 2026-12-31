import type { NotificationKind } from "@/modules/notifications/domain/notificationKinds"
import type { E2eeRowTable } from "../encryptedColumns"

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
  /** 暗号化したグループに一度でも入った時刻（#300）。グループが消えても残る */
  groupEncryptedAt: Date | null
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

/** 平文の値が残っている個人の行。values は平文の列だけ */
export interface PlaintextRow {
  table: E2eeRowTable
  id: string
  /** マイクロ秒までの文字列。reencrypt の baseUpdatedAt にそのまま返す */
  updatedAt: string
  values: Record<string, string>
}

/** 個人の行に書く、端末が暗号化した値 */
export interface ReencryptedRow {
  table: E2eeRowTable
  id: string
  baseUpdatedAt: string
  values: Record<string, string | undefined>
}

/** 鍵の組の変更で本人に知らせる種類 */
export type KeyNoticeKind = Extract<
  NotificationKind,
  | "key_passkey_added"
  | "key_passkey_removed"
  | "recovery_replaced"
  | "reset_requested"
  | "reset_cancelled"
  | "reset_executed"
>

/**
 * 利用者の鍵の組の行をロックしたトランザクションの中でできること。
 * 同じ利用者の要求はここで順に並ぶ（design.md の D1「サーバーの順番」）
 */
export interface LockedKeySet {
  /** ロックした後の値。行がなければ null */
  readonly keySet: KeySet | null
  /** 本人のお知らせを、同じトランザクションで入れる（#376）。ほかの行を書く前に呼ぶ */
  addNotice(kind: KeyNoticeKind, now: Date): Promise<void>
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
  /**
   * 本人の個人の行で、updated_at が baseUpdatedAt と同じで、送られた列の今の値がどれも平文の行だけを書き換え、
   * 書いた件数を返す。field_modified_at は変えず（LWW を動かさない）、updated_at を進める。
   * withLock に writesSyncRows を渡したときだけ呼ぶ
   */
  reencryptRows(rows: readonly ReencryptedRow[]): Promise<number>
  /** 平文の値が残っている個人の行があるか */
  hasPlaintextRows(): Promise<boolean>
  /** 移行済みにし、それまでの操作の記録（平文の patch が入りうる）を消す */
  completeMigration(now: Date): Promise<void>
  /** 作り直しの申し込みを入れる */
  requestReset(now: Date, executeAfter: Date): Promise<void>
  /** 作り直しの申し込みを消し、取り消した時刻を入れる */
  cancelReset(now: Date): Promise<void>
  /**
   * 本人の個人の行と操作の記録を消し、包みを論理削除して、鍵のない generation の組にする。グループの行は残す。
   * 公開鍵の組・グループの鍵の本人の包み・本人の申し込みも消す（グループには「鍵待ち」で残る。#300）。
   * 外部のエージェントのトークンも全部消す（#304）
   */
  executeReset(generation: number, now: Date): Promise<void>
}

export interface LockOptions {
  /** 行がなければ先に作る（世代 1・鍵なし） */
  create: boolean
  /** 鍵の組の行がないときに始まった書き込み（lockKeySetForWrite）が終わるのも待つ */
  waitForKeylessWrites?: boolean
  /** work が同期の行の updated_at を進める（reencryptRows）。sync.pull が取りこぼさないよう、時間の上限を超えたら全部戻す */
  writesSyncRows?: boolean
}

export interface KeySetRepository {
  /** 鍵の組と、論理削除されていない包みを、同じ時点で読む。行がなければ null */
  find(userId: string): Promise<{ keySet: KeySet; wraps: StoredKeyWrap[] } | null>
  /** 平文の値が残っている本人の個人の行（論理削除された行も含む）を limit 件まで読む */
  findPlaintextRows(userId: string, limit: number): Promise<PlaintextRow[]>
  /**
   * 1 つのトランザクションで鍵の組の行を `FOR UPDATE` で取り、work を動かす。work が投げれば全部戻る
   */
  withLock<T>(userId: string, options: LockOptions, work: (locked: LockedKeySet) => Promise<T>): Promise<T>
}
