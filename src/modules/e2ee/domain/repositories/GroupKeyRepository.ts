import type { E2eeTable } from "../encryptedColumns"
import type { GroupEncryption } from "../groupEncryption"
import type { KeySet } from "./KeySetRepository"

/** 利用者の公開鍵の組（#300。design.md の D1）。サーバーは秘密鍵を開けない */
export interface StoredIdentity {
  userId: string
  /** 個人の鍵の世代。今の世代と違うものは、使えない */
  generation: number
  publicKey: string
  wrappedPrivateKey: string
  /** SHA-256（本人の値） */
  proofHash: string
}

export interface StoredGroupKey {
  id: string
  groupId: string
  version: number
  /** この鍵で包んだ、1 つ前の版の鍵（版 1 は null） */
  previousWrapped: string | null
  /** SHA-256（通行の値） */
  accessHash: string
}

/** グループの鍵の包み。sealed（公開鍵で包んだもの）か selfWrapped（本人の DK で包んだもの）のどちらかは必ずある */
export interface GroupKeyWrap {
  userId: string
  sealed: string | null
  selfWrapped: string | null
  memberProof: string
}

/** 本人の鎖の 1 段。sealed・selfWrapped は、本人の包みがなければどちらも null */
export interface OwnChainKey {
  keyId: string
  version: number
  previousWrapped: string | null
  sealed: string | null
  selfWrapped: string | null
}

export interface MemberKeyState {
  userId: string
  /** 今の世代の公開鍵（登録がなければ null） */
  publicKey: string | null
  /** 今の鍵の包みに付いた、公開鍵の証し */
  memberProof: string | null
  /** 公開鍵を登録し、個人のデータの移行を終えた（切り替えを始める条件） */
  ready: boolean
  /** 今の鍵の包みがある */
  hasWrap: boolean
  /** 鍵を持つ人（どれかの版の self と、今の鍵の包みがある） */
  holdsKey: boolean
}

export interface GroupKeyState {
  group: GroupEncryption
  /** 本人の包みのある一番新しい版まで */
  chain: OwnChainKey[]
  members: MemberKeyState[]
}

export interface MyGroupWraps {
  identity: Pick<StoredIdentity, "generation" | "publicKey" | "wrappedPrivateKey"> | null
  /** 本人の包みのあるグループ（消えたグループも含む） */
  groups: { groupId: string; chain: OwnChainKey[] }[]
}

/** 平文の値が残っているグループの行（グループの名前も含む）。values は平文の列だけ */
export interface GroupPlaintextRow {
  table: E2eeTable
  id: string
  updatedAt: string
  values: Record<string, string>
}

export interface GroupReencryptedRow {
  table: E2eeTable
  id: string
  baseUpdatedAt: string
  values: Record<string, string | undefined>
}

/** 自分の鍵の組をロックした状態での、公開鍵の登録 */
export interface LockedIdentity {
  readonly keySet: KeySet | null
  identity(): Promise<StoredIdentity | null>
  saveIdentity(identity: Omit<StoredIdentity, "userId">): Promise<void>
  /** 前の公開鍵で包んだものは開けないので外す。self のある包みは残し、証しを新しくする。本人の申し込みも消す */
  dropSealedWraps(memberProofs: readonly { keyId: string; memberProof: string }[]): Promise<void>
}

/** グループの行をロックした状態での読み書き。メンバーは、ロックの後に読んだもの */
export interface LockedGroup {
  readonly group: GroupEncryption
  readonly memberIds: readonly string[]
  /** ロックした利用者の鍵の組 */
  readonly keySets: ReadonlyMap<string, KeySet>
  /** このグループの鍵 */
  key(keyId: string): Promise<StoredGroupKey | null>
  /** 今の世代の公開鍵だけを返す */
  identities(userIds: readonly string[]): Promise<Map<string, StoredIdentity>>
  /** その鍵の包みがある、今のメンバー */
  wrappedMemberIds(keyId: string): Promise<string[]>
  /** 鍵と包みを入れて、今の鍵にする。入れ替えの印と、有効な QR の招待を消す。同じ ID の鍵があれば false */
  installKey(key: StoredGroupKey & { createdBy: string }, wraps: readonly GroupKeyWrap[]): Promise<boolean>
  /** 切り替えを始め、メンバーに「暗号化したグループに入った」印を付ける */
  startEncryption(now: Date): Promise<void>
  /** 本人の包みの self を置く。包みの行がなければ false */
  saveSelfWrap(keyId: string, userId: string, selfWrapped: string): Promise<boolean>
  /** 本人の包みを、self だけの新しいものに置き換え、本人の申し込みを消す */
  replaceWrap(keyId: string, wrap: { userId: string; selfWrapped: string; memberProof: string }): Promise<void>
  findPlaintextRows(limit: number): Promise<GroupPlaintextRow[]>
  /** 読んだときのままで、今の値が平文の行だけに書き、書いた件数を返す */
  reencryptRows(rows: readonly GroupReencryptedRow[]): Promise<number>
  /** 切り替え済みにし、グループの行の操作の記録を消す */
  completeMigration(now: Date): Promise<void>
}

export interface GroupLockOptions {
  /** 先にロックする鍵の組。all はメンバー全員 */
  keySets: "all" | "self" | "none"
  /** グループの行のロック */
  group: "update" | "share"
}

export interface GroupKeyRepository {
  /** 本人の公開鍵・包み・鎖。同じスナップショットで読む */
  readMyWraps(userId: string): Promise<MyGroupWraps>
  /** グループの鍵の状態。グループがないか、本人がメンバーでなければ null */
  readState(userId: string, groupId: string): Promise<GroupKeyState | null>
  withIdentityLock<T>(userId: string, work: (locked: LockedIdentity) => Promise<T>): Promise<T>
  /**
   * 「鍵の組（ID の順）→ グループの行」の順にロックして work を流す。グループがないか、本人がメンバーでなければ、
   * work を呼ばずに null
   */
  withGroupLock<T>(
    userId: string,
    groupId: string,
    options: GroupLockOptions,
    work: (locked: LockedGroup) => Promise<T>
  ): Promise<{ result: T } | null>
}
