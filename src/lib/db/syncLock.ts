import Dexie from "dexie"
import type { ShoppingMemosDB } from "./index"
import { getUserDb, userDbName } from "./userDb"

/** ユーザー DB を、同期エンジンやほかのタブと取り合わずに書き換えるための道具 */

/** 使うのはこの 2 つだけ。steal は使わない（止まっているように見えるページが動き出すと、二重に送るため） */
export interface LockRequestOptions {
  signal?: AbortSignal
  /** すぐに取れなければ、待たずに null で callback を呼ぶ */
  ifAvailable?: boolean
}

export interface LockManagerLike {
  request(name: string, options: LockRequestOptions, callback: (lock: unknown) => Promise<void>): Promise<unknown>
}

/** ロックを期限までに取れなかった（中の処理は始めていない） */
export class SyncLockTimeoutError extends Error {
  constructor() {
    super("同期のロックを時間内に取れませんでした")
    this.name = "SyncLockTimeoutError"
  }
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
  await locks.request(syncLockName(userId), {}, async () => {
    result = { value: await work() }
  })
  return result!.value
}

/**
 * ロックを期限まで待ち、取れたら動かす。過ぎたら SyncLockTimeoutError（#354。ほかのページが止まっていると、
 * ロックを持ったまま離さないことがある）。取った後の処理は、期限を過ぎても打ち切らない
 */
export async function requestLockWithin(
  name: string,
  timeoutMs: number,
  work: () => Promise<void>,
  locks: LockManagerLike | null = defaultLocks()
): Promise<void> {
  if (!locks) return work()
  const controller = new AbortController()
  let expired = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true
      reject(new SyncLockTimeoutError())
      controller.abort()
    }, timeoutMs)
  })
  const request = locks.request(name, { signal: controller.signal }, async () => {
    // 期限と行き違いに取れたときは、始めずに離す（呼んだ側は、取れなかったものとして先へ進んでいる）
    if (expired) return
    clearTimeout(timer)
    await work()
  })
  try {
    await Promise.race([request, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * ユーザーの DB があるときだけ開く（読む・消すだけのために、DB を作らない）。
 * Dexie.exists は使わない。DB がないと一度作ってから消すので、起動のときに画面が同時に作った DB まで消してしまう
 */
export async function existingUserDb(userId: string): Promise<ShoppingMemosDB | null> {
  if (typeof indexedDB === "undefined") return null
  return (await Dexie.getDatabaseNames()).includes(userDbName(userId)) ? getUserDb(userId) : null
}
