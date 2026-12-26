import type { Bytes, DeviceCopyKey } from "./crypto"

/**
 * 作り直しの写し（#299。design-recovery.md）: 鍵の世代が変わる前の個人のデータを、端末だけの鍵で暗号化して残したもの。
 * 鍵をなくした人の唯一の写しになりうるので、新しい鍵で書き戻し終えたとき・申し込みが取り消されたとき・
 * 利用者が消すと決めたときのほかは消さない
 *
 * - `preparing`: 写したが、申し込み（か実行）がサーバーに届いたか分からない
 * - `waiting`: 申し込みがあり、実行を待っている。鍵が開いている間は、手元のデータに合わせて写し直す
 * - `ask`: ほかの端末で作り直された。書き戻すかを利用者に聞く
 * - `restore`: 新しい鍵が開いたら書き戻す
 * - `failed`: 書き戻したが、サーバーが受け付けないものがあった。もう一度送るか、消すかを利用者に聞く
 */
export type ResetCopyPhase = "preparing" | "waiting" | "ask" | "restore" | "failed"

export interface ResetCopy {
  phase: ResetCopyPhase
  /** 写したデータの、鍵の世代 */
  generation: number
  /** 書くたびに替わる印 */
  revision: string
  /** 端末だけの鍵（取り出せない） */
  key: DeviceCopyKey
  sealed: Bytes
  /** 写した行の数 */
  rowCount: number
  /** `failed` のとき、受け付けられなかった数 */
  failedCount?: number
  createdAt: Date
}
