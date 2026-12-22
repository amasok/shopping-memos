import Dexie from "dexie"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import { DB_OPEN_TIMEOUT_MS } from "@/lib/db/versionEvents"
import { ResetCopySaveError, retirePersonalData, saveResetCopy } from "@/infrastructure/sync/resetCopy"
import { defaultLocks, syncLockName, withSyncLock, type LockManagerLike } from "@/lib/db/syncLock"
import { clearRuntimeCaches } from "@/lib/sw/clearRuntimeCaches"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { deviceKeyStore, hasResetCopy, removeResetCopy } from "@/modules/e2ee/infrastructure/deviceKeyStore"
import { clearLastKnownUser, isValidUserId, readLastKnownUser } from "./lastKnownUser"

export { hasResetCopy, syncLockName }

/**
 * 端末の後始末（#62 O9 の D3）。ログアウト・すべての端末からのログアウト・違うユーザーのログイン・
 * セッション切れのときに、そのユーザーの DB・SW のランタイムキャッシュ・lastKnownUser を消す。
 * ゲスト DB・プリキャッシュ・フォントのキャッシュ・ほかのアカウントの pendingMerge には触れない
 */

/**
 * ログアウトの前に、ユーザー DB のキューに送っていない変更があった（#62 O9 の D3・D4）。
 * 破棄の指定（discard: true）なしのログアウトは、サーバーのログアウトも端末の後始末もせずに止まる
 */
export class UnsentChangesError extends Error {
  constructor(readonly count: number) {
    super(`送っていない変更が ${count} 件あります`)
    this.name = "UnsentChangesError"
  }
}

/** 消せなかったユーザー DB の ID（次の起動で消し直す） */
export const PENDING_USER_DB_DELETION_KEY = "pendingUserDbDeletion"

/** ほかのタブが DB を閉じるのを待つ長さ（blocked のまま過ぎたら、待つのをやめて次の起動に回す） */
export const USER_DB_DELETE_TIMEOUT_MS = 3_000

/** 記録に残す ID の上限（壊れた値で localStorage を膨らませない） */
const MAX_PENDING_IDS = 20

/**
 * ログアウトの前に、作り直しの写しがあった（#299）。消えると確かめる（discardResetCopy: true）までは、
 * サーバーのログアウトも端末の後始末もせずに止まる
 */
export class ResetCopyLeftError extends Error {
  constructor() {
    super("作り直しの待ちのデータがこの端末にあります")
    this.name = "ResetCopyLeftError"
  }
}

/**
 * 端末の DB を期限までに読めなかった（#354）。ほかのページが止まっていると、開くのを待ち続けることがある。
 * ログアウトの前の確かめでこれになったら、サーバーのログアウトも端末の後始末もせずに止まる
 */
export class UserDbTimeoutError extends Error {
  constructor() {
    super("端末のデータを時間内に読めませんでした")
    this.name = "UserDbTimeoutError"
  }
}

/** 端末の DB の読みを期限まで待つ。過ぎたら UserDbTimeoutError（読みそのものは取り消せず、裏で続く） */
export async function withinUserDbTimeout<T>(work: Promise<T>, timeoutMs: number = DB_OPEN_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new UserDbTimeoutError()), timeoutMs)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** 消せなかったユーザー DB の ID の一覧（形の合わない値は捨てる） */
export function readPendingUserDbDeletion(): string[] {
  const store = storage()
  if (!store) return []
  try {
    const raw = store.getItem(PENDING_USER_DB_DELETION_KEY)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter(isValidUserId))].slice(-MAX_PENDING_IDS)
  } catch {
    return []
  }
}

function writePendingUserDbDeletion(ids: string[]): void {
  const store = storage()
  if (!store) return
  try {
    if (ids.length === 0) store.removeItem(PENDING_USER_DB_DELETION_KEY)
    else store.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify(ids.slice(-MAX_PENDING_IDS)))
  } catch {
    // ストレージが使えないときは記録しない
  }
}

/** 消すべきユーザー DB の ID を記録する（消し終わるまで。途中で閉じても次の起動で消し直す） */
export function addPendingUserDbDeletion(userId: string): void {
  const ids = readPendingUserDbDeletion()
  // 上限を超えたら古いものから落とす（新しく消せなかった ID を残す）
  if (!ids.includes(userId)) writePendingUserDbDeletion([...ids, userId].slice(-MAX_PENDING_IDS))
}

/** 記録からこの ID を外す（そのユーザーがログインを確かめたとき・消せたとき。D2・D3） */
export function forgetPendingUserDbDeletion(userId: string): void {
  const ids = readPendingUserDbDeletion()
  if (ids.includes(userId)) writePendingUserDbDeletion(ids.filter((id) => id !== userId))
}

/** 終わったら true、失敗したか timeoutMs を過ぎたら、待つのをやめて false */
async function finishedWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => false
      ),
      timeout,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** 暗号化の鍵を捨てる（#299）。ユーザー DB を消せずに残るときも、鍵は残さない */
async function dropKeys(userId: string, timeoutMs: number): Promise<void> {
  keyVault.revoke(userId)
  if (keyVault.getSnapshot().open?.userId === userId) keyVault.clear()
  await finishedWithin(deviceKeyStore.clear(userId), timeoutMs)
}

/**
 * 送っていない変更を残したままセッションが切れたとき、鍵だけを消す（#299）。変更は `e1.` で積まれているので、
 * ログインし直して鍵を開けば続きから送れる。包みの写しは残す（オフラインの解除と、暗号化が始まった印のため）
 */
export async function lockUserDevice(userId: string, timeoutMs: number = USER_DB_DELETE_TIMEOUT_MS): Promise<void> {
  keyVault.revoke(userId)
  if (keyVault.getSnapshot().open?.userId === userId) keyVault.clear()
  await finishedWithin(deviceKeyStore.remove(userId), timeoutMs)
}

/**
 * ユーザー DB を消す（先に dropKeys で鍵を空にしておく）。ほかのタブが開いていて（blocked）3 秒を過ぎたら、待つのをやめて false を返す。
 * 消す要求そのものは残るので、ほかのタブが閉じたあとに消えることもある
 */
function deleteUserDbWithin(userId: string, timeoutMs: number): Promise<boolean> {
  return finishedWithin(deleteUserDb(userId), timeoutMs)
}

/**
 * 作り直しの写しがあるか（#299）。鍵をなくした人の唯一の写しになりうるので、
 * 確かめられないとき（読めない・時間切れ）も、あるものとして DB を残す（次の起動で確かめ直す）
 */
async function mayHaveResetCopy(userId: string, timeoutMs: number): Promise<boolean> {
  let found = true
  const checked = await finishedWithin(
    hasResetCopy(userId).then((has) => {
      found = has
    }),
    timeoutMs
  )
  return !checked || found
}

export interface CleanupOptions {
  /** 作り直しの写しも消す（利用者が、消えると確かめたときだけ） */
  discardResetCopy?: boolean
  /** 既定は navigator.locks（null で使わない） */
  locks?: LockManagerLike | null
  timeoutMs?: number
  /**
   * ロックを取ったあと、消す直前に確かめる。true なら何も消さずに戻る
   * （違うユーザーへの切り替えの後始末の途中で、前のユーザーが入り直したとき。D2）
   */
  abortIf?: () => boolean
}

/**
 * ユーザーの端末の後始末（D3）。
 * 1. 同期エンジンと同じ Web Lock を取り、同期の途中（ほかのタブを含む）が終わるのを待つ
 * 2. ロックの中で暗号化の鍵を空にしてから、ユーザー DB を消す。3 秒で消せなければ pendingUserDbDeletion に残す。
 *    ロックを取れなかったときも、消さずに pendingUserDbDeletion に残す（次の起動で消し直す）。
 *    作り直しの写しがある DB は、消してよいと利用者が確かめた（discardResetCopy）とき以外は消さない（#299）
 * 3. ランタイムキャッシュ（pages・rsc・images）を消す
 * 4. lastKnownUser がこの ID なら消す
 */
export async function cleanupUserDevice(userId: string, options: CleanupOptions = {}): Promise<void> {
  let aborted = false
  if (isValidUserId(userId)) {
    const timeoutMs = options.timeoutMs ?? USER_DB_DELETE_TIMEOUT_MS
    const deleteDb = async () => {
      aborted = options.abortIf?.() ?? false
      if (aborted) return
      await dropKeys(userId, timeoutMs)
      // 鍵を消している間に入り直していたら、送っていない変更は残す（鍵は開き直せる）
      aborted = options.abortIf?.() ?? false
      if (aborted) return
      // DB を消せずに残るときも、確かめたとおり写しは消す
      if (options.discardResetCopy) await finishedWithin(removeResetCopy(userId), timeoutMs)
      const keep = !options.discardResetCopy && (await mayHaveResetCopy(userId, timeoutMs))
      const deleted = !keep && (await deleteUserDbWithin(userId, timeoutMs))
      if (deleted) forgetPendingUserDbDeletion(userId)
      else addPendingUserDbDeletion(userId)
    }
    const locks = options.locks !== undefined ? options.locks : defaultLocks()
    if (locks) {
      try {
        await locks.request(syncLockName(userId), deleteDb)
      } catch (cause) {
        console.error("Failed to lock the user DB for cleanup:", cause)
        if (!options.abortIf?.()) await dropKeys(userId, timeoutMs)
        addPendingUserDbDeletion(userId)
      }
    } else {
      await deleteDb()
    }
  } else if (options.abortIf?.()) {
    aborted = true
  }
  if (aborted) return
  await clearRuntimeCaches()
  clearLastKnownUser(userId)
}

/**
 * 消せなかったユーザー DB を消し直す（AuthProvider の最初の effect。D3）。
 * lastKnownUser のユーザーの DB は消さない（そのユーザーが再ログインして残した未送信の変更を消さないため）
 */
export async function retryPendingUserDbDeletion(timeoutMs: number = USER_DB_DELETE_TIMEOUT_MS): Promise<void> {
  const ids = readPendingUserDbDeletion()
  if (ids.length === 0) return
  const keep = readLastKnownUser()?.id
  for (const id of ids) {
    if (id === keep) continue
    await dropKeys(id, timeoutMs)
    if (await mayHaveResetCopy(id, timeoutMs)) continue
    if (await deleteUserDbWithin(id, timeoutMs)) forgetPendingUserDbDeletion(id)
  }
}

/**
 * 個人のデータを消して作り直すとき（#299）: 同期を止めてサーバーの作業（新しい世代を返す）をし、成功したら端末の個人の行を片づける。
 * 鍵が開いていれば、先に端末のデータを写す（写せなければ、サーバーに頼まずに失敗する）。
 * 個人の未送信の変更は写しに入り、グループの行と未送信の変更は端末に残る。
 * withoutCopy は、写しを置けない端末で利用者が選んだとき（前からある写しは残す）
 */
export async function resetUserDbAfter(
  userId: string,
  serverWork: () => Promise<number>,
  { locks = defaultLocks(), withoutCopy = false }: { locks?: LockManagerLike | null; withoutCopy?: boolean } = {}
): Promise<void> {
  await withSyncLock(
    userId,
    async () => {
      // 端末の行を解く鍵。サーバーの作業の後に手放すので、先に持っておく
      const key = withoutCopy ? null : deviceKeys.currentKey(userId)
      if (key && (await userDbExists(userId))) {
        try {
          await saveResetCopy(getUserDb(userId), userId, key)
        } catch (cause) {
          throw new ResetCopySaveError({ cause })
        }
      }
      const nextGeneration = await serverWork()
      // 前の世代の鍵は、ほかのタブも含めて使わせない
      keyVault.revoke(userId)
      if (keyVault.getSnapshot().open?.userId === userId) keyVault.clear()
      if (await userDbExists(userId)) {
        await retirePersonalData(getUserDb(userId), userId, nextGeneration, key)
      }
    },
    locks
  )
}

/**
 * ユーザー DB があるか（無ければ作らずに false。IndexedDB のない環境では DB もないので false）。
 * Dexie.exists は、無いと一度作ってから消すので、同時に作っている DB まで消しうる。名前の一覧で確かめる
 */
export async function userDbExists(userId: string): Promise<boolean> {
  if (!isValidUserId(userId) || typeof indexedDB === "undefined") return false
  return (await Dexie.getDatabaseNames()).includes(userDbName(userId))
}

/**
 * ユーザー DB のキューの全件（pending・inflight・failed。D4）。
 * 同期エンジンの状態ではなく DB を直接数える。DB が無ければ作らずに 0。
 * 期限までに数えられなければ UserDbTimeoutError（変更があるかわからないので、0 とは扱わない）
 */
export function countQueue(userId: string, timeoutMs?: number): Promise<number> {
  const count = async () => ((await userDbExists(userId)) ? getUserDb(userId).syncQueue.count() : 0)
  return withinUserDbTimeout(count(), timeoutMs)
}
