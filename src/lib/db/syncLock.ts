import Dexie from "dexie"
import type { ShoppingMemosDB } from "./index"
import { getUserDb, userDbName } from "./userDb"

/** ユーザー DB を、同期エンジンやほかのタブと取り合わずに書き換えるための道具 */

export interface LockManagerLike {
  request(name: string, callback: () => Promise<void>): Promise<unknown>
}

/** 同期エンジンと同じ Web Lock の名前（src/contexts/SyncContext.tsx） */
export function syncLockName(userId: string): string {
  return `shopping-memos-sync-${userId}`
}

export function defaultLocks(): LockManagerLike | null {
  return typeof navigator !== "undefined" && navigator.locks ? (navigator.locks as unknown as LockManagerLike) : null
}

/** 同期のロックの中で動かす。ロックの中（同期エンジンの処理の途中など）から呼ぶと、自分を待って止まる */
export async function withSyncLock<T>(
  userId: string,
  work: () => Promise<T>,
  locks: LockManagerLike | null = defaultLocks()
): Promise<T> {
  if (!locks) return work()
  let result: { value: T } | undefined
  await locks.request(syncLockName(userId), async () => {
    result = { value: await work() }
  })
  return result!.value
}

/**
 * ユーザーの DB があるときだけ開く（読む・消すだけのために、DB を作らない）。
 * Dexie.exists は使わない。DB がないと一度作ってから消すので、起動のときに画面が同時に作った DB まで消してしまう
 */
export async function existingUserDb(userId: string): Promise<ShoppingMemosDB | null> {
  if (typeof indexedDB === "undefined") return null
  return (await Dexie.getDatabaseNames()).includes(userDbName(userId)) ? getUserDb(userId) : null
}
