import type { DataKey, StoredAccountKey } from "./crypto"
import type { KeyWrapSlot } from "./repositories/KeySetRepository"

/**
 * 端末に置く鍵の規則（#299 の段階 3。design-local.md）
 *
 * - `prf`: パスキーで開ける端末。データの鍵（DK）だけを置き、最後に使ってから 24 時間で消す
 * - `persistent`: パスキーで開けない端末。DK とアカウントの鍵（AK）を、期限なしで置く
 */
export type UnlockMethod = "prf" | "persistent"

/** `prf` の端末の鍵を、最後に使ってから残しておく長さ */
export const UNLOCK_TTL_MS = 24 * 60 * 60 * 1000

/** 最後に使った時刻を、端末の DB に書く間隔 */
export const TOUCH_INTERVAL_MS = 5 * 60 * 1000

/** 期限が切れているか。端末の時計が大きく戻っていたときも、確かめられないので切れたことにする */
export function isUnlockExpired(key: { method: UnlockMethod; lastUsedAt: number }, now: number): boolean {
  return key.method === "prf" && !(Math.abs(now - key.lastUsedAt) <= UNLOCK_TTL_MS)
}

export interface DeviceKey {
  generation: number
  method: UnlockMethod
  /** 個人のデータの鍵（取り出せない） */
  dataKey: DataKey
  /** アカウントの鍵（取り出せる）。`persistent` のときだけ */
  accountKey?: StoredAccountKey
  lastUsedAt: number
}

/** サーバーの鍵の包みの写し。オフラインでも鍵を開けるように置く */
export interface KeySetCopy {
  generation: number
  wraps: readonly (KeyWrapSlot & { id: string; targetVersion: number; wrapped: string })[]
  /** 個人のデータの暗号化が始まっているか */
  encryptionStarted: boolean
}

/** 鍵を置く所（ユーザーごとの端末の DB の keyStore） */
export interface DeviceKeyStore {
  read(userId: string): Promise<DeviceKey | null>
  write(userId: string, key: DeviceKey): Promise<void>
  /** 最後に使った時刻を進め、今の鍵を返す。消えていれば、作り直さずに null */
  touch(userId: string, at: number): Promise<DeviceKey | null>
  /** 期限が切れていれば消して null。ほかのタブが使っていて切れていなければ、その鍵を返す */
  expire(userId: string, now: number): Promise<DeviceKey | null>
  remove(userId: string): Promise<void>
  readKeySet(userId: string): Promise<KeySetCopy | null>
  /** null なら写しを消す。世代が変わっていれば、前の世代の鍵も消す */
  writeKeySet(userId: string, generation: number, keySet: KeySetCopy | null): Promise<void>
  /** 鍵も包みの写しも消す（ログアウト）。作り直しの写し（resetCopy.ts）は消さない */
  clear(userId: string): Promise<void>
}
