import type { UnlockMethod } from "../../domain/deviceKey"
import type { PasskeyPrf } from "./keyOperations"

/**
 * 開いた鍵を、このタブのメモリに持つ所（#299 の段階 2）。
 * ここからは IndexedDB・localStorage・sessionStorage に置かない（端末に残すのは deviceKeys.ts）。
 * アカウントの鍵（AK）は持たない。包みを変える操作は、その場で開き直して行う（design-recovery.md）
 */

export interface OpenVault {
  userId: string
  generation: number
  method: UnlockMethod
  /** 個人のデータの鍵（取り出せない CryptoKey） */
  dataKey: CryptoKey
  lastUsedAt: number
}

/** 使われなかった PRF の値を捨てるまでの長さ */
export const PENDING_PRF_TTL_MS = 10 * 60 * 1000

interface VaultState {
  open: OpenVault | null
  /** まだ包みの作成・解除に使っていない PRF の値（ログイン・登録で返ったもの） */
  pendingPrfs: readonly PasskeyPrf[]
}

const EMPTY: VaultState = { open: null, pendingPrfs: [] }

let state: VaultState = EMPTY
let epoch = 0
let expiry: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

function update(next: VaultState): void {
  state = next
  for (const listener of listeners) listener()
}

export const keyVault = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  getSnapshot: (): VaultState => state,
  getServerSnapshot: (): VaultState => EMPTY,

  /** startedAt は、鍵を開き始めたときの epoch()。その後に clear されていたら、前のユーザーの鍵なので持たない */
  setOpen(open: OpenVault, startedAt: number): void {
    if (startedAt === epoch) update({ ...state, open })
  },

  /** 最後に使った時刻を進める。画面には出ない値なので、知らせない */
  touch(at: number): void {
    if (state.open) state.open.lastUsedAt = at
  },

  /** 開いた鍵だけを捨てる（期限切れ・ほかのタブで消えたとき） */
  close(): void {
    if (state.open) update({ ...state, open: null })
  },

  /** 同じパスキーの値は新しいもので置き換える */
  addPendingPrf(prf: PasskeyPrf): void {
    clearTimeout(expiry)
    expiry = setTimeout(() => keyVault.clearPendingPrfs(), PENDING_PRF_TTL_MS)
    update({
      ...state,
      pendingPrfs: [...state.pendingPrfs.filter((p) => p.credentialId !== prf.credentialId), prf],
    })
  },

  /**
   * 待っている PRF の値を受け取る。渡した後は、期限や clear で 0 にならない
   * （使っている途中で消えると、値が全部 0 の、誰でも開ける包みができてしまうため）。
   * 受け取った側が、使い終わったら fill(0) で消す
   */
  takePendingPrfs(): readonly PasskeyPrf[] {
    clearTimeout(expiry)
    const taken = state.pendingPrfs
    if (taken.length > 0) update({ ...state, pendingPrfs: [] })
    return taken
  },

  /** 途中で clear された（ログアウト・ユーザーの切り替え）かを見分ける番号 */
  epoch: (): number => epoch,

  clearPendingPrfs(): void {
    clearTimeout(expiry)
    if (state.pendingPrfs.length === 0) return
    for (const prf of state.pendingPrfs) prf.output.fill(0)
    update({ ...state, pendingPrfs: [] })
  },

  /** 鍵も PRF の値も捨てる（ログアウト・ユーザーの切り替え・鍵の作り直し） */
  clear(): void {
    epoch++
    keyVault.clearPendingPrfs()
    if (state.open) update(EMPTY)
  },
}
