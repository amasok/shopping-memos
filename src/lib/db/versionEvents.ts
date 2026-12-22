import type Dexie from "dexie"

/**
 * Dexie のバージョン更新と、端末の DB を開けないときの扱い（#62 O6・#354。offline-support.md「Dexie のバージョン更新」）
 * - 古いタブ: 新しいバージョンで開かれようとしたら（versionchange）、DB を閉じてリロードする
 * - 待っているタブ: 開くのに 5 秒かかるか blocked が来たら、ほかのタブとアプリを閉じる案内を出す。
 *   ほかのページが止まっていると blocked は来ないことがあるので、時間でも見る
 */

/** 端末の DB を待つ長さ。前の版の Service Worker の入れ替え（3 秒 + 1 秒）より長くする */
export const DB_OPEN_TIMEOUT_MS = 5_000

/**
 * 待っているもの（1 つ以上あれば案内を出す）。真偽値 1 つだと、ゲストの DB が開けたときに、
 * ユーザー DB の案内まで消える
 */
const waiting = new Set<unknown>()
const listeners = new Set<() => void>()

/** 待っているものを足す・外す（同じ key は 1 つと数える） */
export function setDbWaiting(key: unknown, isWaiting: boolean): void {
  const before = isDbBlocked()
  if (isWaiting) waiting.add(key)
  else waiting.delete(key)
  if (isDbBlocked() !== before) listeners.forEach((listener) => listener())
}

/** 端末の DB を開けずに待っているか（案内を出すか） */
export function isDbBlocked(): boolean {
  return waiting.size > 0
}

export function subscribeDbBlocked(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** open の 1 回ごとの印 */
export interface DbOpenWatch {
  /** blocked が来た（5 秒を待たずに案内を出す） */
  blocked: () => void
  /** 開けた・失敗した・閉じた */
  end: () => void
}

/** 開くのにかかる時間を測り始める。知らせるだけで、待ちは打ち切らない */
export function watchDbOpen(): DbOpenWatch {
  const key = {}
  const show = () => setDbWaiting(key, true)
  const timer = setTimeout(show, DB_OPEN_TIMEOUT_MS)
  return {
    blocked: show,
    end: () => {
      clearTimeout(timer)
      setDbWaiting(key, false)
    },
  }
}

function reloadPage(): void {
  if (typeof window !== "undefined") window.location.reload()
}

export function attachVersionHandlers(database: Dexie, reload: () => void = reloadPage): void {
  database.on("versionchange", () => {
    database.close()
    reload()
    return false
  })
}
