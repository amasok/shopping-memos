import type { GroupEncryptionState } from "@/shared/schemas/sync"
import type { Bytes, DeviceCopyKey } from "./crypto"

/**
 * 端末に置く、グループの鍵の記録（#300。design.md の D1「端末での置き場所」）。
 * グループの鍵（GK）そのものは置かない。包みは、個人のデータの鍵（DK）が開いていないと解けない
 */

/** 鎖の 1 段。selfWrapped は本人の DK で包んだもの、previousWrapped はこの版の鍵で包んだ 1 つ前の版の鍵 */
export interface GroupChainLink {
  keyId: string
  version: number
  previousWrapped: string | null
  selfWrapped: string | null
}

export interface GroupKeyCopy {
  groupId: string
  /** 今もメンバーか。false なら、消えたグループ（残った行を読むために、鍵だけを持つ）か、抜けたグループ（hasLeft） */
  isMember: boolean
  /**
   * 抜けたと確かめた。包みは消すが、記録は残す（消すと、戻されたときに知らないグループになり、サーバーが平文だと
   * 偽るだけで平文を送り、偽の版 1 の鍵も受け取ってしまう）
   */
  hasLeft?: boolean
  /** 知っている状態。平文には戻らないので、進む向きにだけ変える */
  state: GroupEncryptionState
  /** この端末が、平文のグループとして同期したことがある（最初の鍵を受け取る手がかり） */
  plainSynced: boolean
  /** 開いたことのある一番新しい版（なければ 0）。これより古い版には戻らない */
  knownVersion: number
  /** サーバーが今の鍵だと言っている鍵 */
  currentKeyId: string | null
  /** メンバーが抜けて、鍵の入れ替えを待っている（その間は書き込めない） */
  rotationNeeded: boolean
  chain: readonly GroupChainLink[]
  /** 受け取った鍵を包み直したものを、まだサーバーに置けていない */
  hasUnsavedWrap: boolean
}

/**
 * この端末から出した、参加の申し込み（design.md の「偽の鍵を受け取らない」の 5）。承認で届く鍵を、1 回だけ受け取る手がかり。
 * 申し込みの時点では、どのグループの招待かをサーバーが教えないので、招待の ID で覚える
 */
export interface JoinRequestCopy {
  inviteId: string
  /** 申し込んだときに入っていたグループ（この申し込みで入るグループではない） */
  memberOf: readonly string[]
  /** 招待がもう届いていないと確かめた（承認・断り・取り消し・期限切れのどれか） */
  isSettled: boolean
}

/** この端末から出した、鍵の渡し直しの申し込み（design.md の「偽の鍵を受け取らない」の 5）。承認で届く鍵を、1 回だけ受け取る手がかり */
export interface RekeyRequestCopy {
  groupId: string
  /** 申し込みに使った公開鍵。替わったら、この申し込みでは受け取らない */
  publicKey: string
  /** 申し込む前から届いていた、公開鍵で包まれた鍵。承認では必ず新しいものに替わるので、これは受け取らない */
  seenSealed: readonly string[]
  requestedAt: number
  /** サーバーが受け付けたと確かめた */
  isSent: boolean
}

export interface GroupKeyCopies {
  groups: readonly GroupKeyCopy[]
  /** 本人の包みを読み直す（抜けた・消えたグループがあるか、知らない鍵の値の行が届いた） */
  isStale: boolean
  /** 前の版の端末が書いた記録にはない */
  joinRequests?: readonly JoinRequestCopy[]
  /** 1 つのグループに 1 つまで。前の版の端末が書いた記録にはない */
  rekeyRequests?: readonly RekeyRequestCopy[]
}

export const NO_GROUP_KEYS: GroupKeyCopies = { groups: [], isStale: false }

export interface GroupKeyStore {
  read(): Promise<GroupKeyCopies>
  /** 読んで変えるまでを 1 つのトランザクションでする。change が同じものを返したら書かない */
  update(change: (current: GroupKeyCopies) => GroupKeyCopies): Promise<GroupKeyCopies>
}

/**
 * 作り直しの間、グループの鍵を失わないための写し（design.md の D6）。GK を、端末だけの取り出せない鍵で包む。
 * 新しい DK で包み直し終えたときと、作り直しが取り消されたときに消す
 */
export interface GroupKeyResetCopy {
  /** 写したときの、個人の鍵の世代 */
  generation: number
  /** 申し込む前に置いた日時（申し込みの途中の写しを、ほかのタブに片づけさせないため） */
  createdAt: Date
  revision: string
  key: DeviceCopyKey
  sealed: Bytes
}
