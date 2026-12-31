import Dexie from "dexie"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import { DB_OPEN_TIMEOUT_MS } from "@/lib/db/versionEvents"
import { discardAllOperations } from "@/infrastructure/sync/failedOperations"
import { saveGroupKeyResetCopy } from "@/infrastructure/sync/groupKeyResetCopy"
import { ResetCopySaveError, retirePersonalData, saveResetCopy } from "@/infrastructure/sync/resetCopy"
import { defaultLocks, requestLockWithin, syncLockName, withSyncLock, type LockManagerLike } from "@/lib/db/syncLock"
import { releaseDevicePush } from "@/lib/push/pushSubscription"
import { clearRuntimeCaches } from "@/lib/sw/clearRuntimeCaches"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import {
  deviceKeyStore,
  hasResetCopy,
  removeResetCopy,
  withOwnConnection,
} from "@/modules/e2ee/infrastructure/deviceKeyStore"
import { clearLastKnownUser, isValidUserId, markSessionEnded, readLastKnownUser } from "./lastKnownUser"

export { hasResetCopy, syncLockName }

/** ログに出すエラーの種類。メッセージや中身には利用者のデータが入りうるので出さない（#313） */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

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

/**
 * 上の記録のうち、消す前に送っていない変更を数え直す ID（#354）。破棄を選んでいないログアウトで消せなかったとき、
 * 生きているほかのタブが、次の起動までに変更を積むことがあるため
 */
export const PENDING_USER_DB_DELETION_RECHECK_KEY = "pendingUserDbDeletionRecheck"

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

/** ID の一覧を読む（形の合わない値は捨てる） */
function readIds(key: string): string[] {
  const store = storage()
  if (!store) return []
  try {
    const raw = store.getItem(key)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter(isValidUserId))].slice(-MAX_PENDING_IDS)
  } catch {
    return []
  }
}

/** 書けたら true（ストレージが使えないときは記録しない） */
function writeIds(key: string, ids: string[]): boolean {
  const store = storage()
  if (!store) return false
  try {
    if (ids.length === 0) store.removeItem(key)
    else store.setItem(key, JSON.stringify(ids.slice(-MAX_PENDING_IDS)))
    return true
  } catch {
    return false
  }
}

/** 消せなかったユーザー DB の ID の一覧 */
export function readPendingUserDbDeletion(): string[] {
  return readIds(PENDING_USER_DB_DELETION_KEY)
}

/**
 * 消すべきユーザー DB の ID を記録する（消し終わるまで。途中で閉じても次の起動で消し直す）。
 * recheck なら、次の起動で送っていない変更を数え直す印も付ける。印を書けなければ、数えずに消さないよう記録もしない
 */
export function addPendingUserDbDeletion(userId: string, { recheck = false }: { recheck?: boolean } = {}): void {
  const ids = readPendingUserDbDeletion()
  // 印は記録にある ID の分だけにする（古い印で、上限を埋めない）
  const others = readIds(PENDING_USER_DB_DELETION_RECHECK_KEY).filter((id) => id !== userId && ids.includes(id))
  const isMarked = writeIds(PENDING_USER_DB_DELETION_RECHECK_KEY, recheck ? [...others, userId] : others)
  if (recheck && !isMarked) return
  // 上限を超えたら古いものから落とす（新しく消せなかった ID を残す）
  if (!ids.includes(userId)) writeIds(PENDING_USER_DB_DELETION_KEY, [...ids, userId])
}

/** 記録と数え直す印からこの ID を外す（そのユーザーがログインを確かめたとき・消せたとき。D2・D3） */
export function forgetPendingUserDbDeletion(userId: string): void {
  // 先に記録を外す（途中で閉じても、印のない記録を残さない）
  for (const key of [PENDING_USER_DB_DELETION_KEY, PENDING_USER_DB_DELETION_RECHECK_KEY]) {
    const ids = readIds(key)
    if (ids.includes(userId)) writeIds(key, ids.filter((id) => id !== userId))
  }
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
 * 送っていない変更を残したままセッションが切れたとき、鍵を消し（#299）、プッシュの購読を解く（#376）。変更は `e1.` で
 * 積まれているので、ログインし直して鍵を開けば続きから送れる。包みの写しは残す（オフラインの解除と、暗号化が始まった印のため）
 */
export async function lockUserDevice(userId: string, timeoutMs: number = USER_DB_DELETE_TIMEOUT_MS): Promise<void> {
  const releasing = releaseDevicePush(userId, { isSignedIn: false })
  await removeKeys(userId, timeoutMs)
  await releasing
}

async function removeKeys(userId: string, timeoutMs: number): Promise<void> {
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

/** 送っていない変更があるか。数えられなければ、あるものとして DB を残す */
async function mayHaveUnsentChanges(userId: string, timeoutMs: number): Promise<boolean> {
  const count = await countQueue(userId, timeoutMs).catch(() => null)
  return count !== 0
}

/**
 * 写しのために残す DB から、送っていない変更だけを捨てる（#345）。捨てられなければ、lastKnownUser を残して、
 * 次の起動でもう一度知らせる（黙って残すと、同じ人が入り直したときに送られる）
 */
async function discardUnsentChanges(userId: string, timeoutMs: number): Promise<CleanupOutcome> {
  if (await finishedWithin(withOwnConnection(userId, discardAllOperations, undefined), timeoutMs)) return "done"
  console.error("Failed to discard unsent changes")
  return "sessionEnded"
}

export interface CleanupOptions {
  /** 作り直しの写しも消す（利用者が、消えると確かめたときだけ） */
  discardResetCopy?: boolean
  /** 作り直しの写しのために DB を残すときも、送っていない変更は捨てる（利用者が、捨てると確かめたときだけ。#345） */
  discardUnsent?: boolean
  /** 既定は navigator.locks（null で使わない） */
  locks?: LockManagerLike | null
  timeoutMs?: number
  /**
   * 鍵を捨てる前・DB を消す直前・記録に入れる直前に確かめる。true ならそこでやめて戻る
   * （後始末の途中で、消そうとしている人が入り直したとき。D2）
   */
  abortIf?: () => boolean
  /** 別の人がログインしているか（違うユーザーへの切り替え）。前の人のプッシュの登録を、サーバーからも消す（#376） */
  isSignedIn?: boolean
  /**
   * DB を消せずに残ったとき、次の起動でどうするか（#354）。"delete" 以外は、ロックの中でも消す直前に数え直す
   * - "delete"（既定）: そのまま消す（破棄を選んだログアウト・違うユーザーへの切り替え・知らせの「消す」）
   * - "recount": 送っていない変更を数え直し、0 件のときだけ消す（破棄を選んでいないログアウト）
   * - "sessionEnded": ロックを取れないか、送っていない変更があれば、記録に入れず、lastKnownUser を残して、セッション切れの判定からやり直す
   */
  ifLeft?: "delete" | "recount" | "sessionEnded"
}

/**
 * ユーザーの端末の後始末（D3）。
 * 1. 同期エンジンと同じ Web Lock を 3 秒まで待ち、同期の途中（ほかのタブを含む）が終わるのを待つ
 * 2. ロックの中で暗号化の鍵を空にしてから、ユーザー DB を消す。3 秒で消せなければ pendingUserDbDeletion に残す。
 *    ロックを取れなかったとき（ほかのページが止まっているなど。#354）は、鍵だけを捨て、DB は消さずに残す（leaveUserDb）。
 *    作り直しの写しがある DB は、消してよいと利用者が確かめた（discardResetCopy）とき以外は消さない（#299）
 * 3. ランタイムキャッシュ（pages・rsc・images）を消す
 * 4. lastKnownUser がこの ID なら消す（セッション切れでロックを取れなかったときは残す）
 *
 * プッシュの購読（#376）は、ロックを待たずに並行して解き、最後に待つ
 */
export async function cleanupUserDevice(userId: string, options: CleanupOptions = {}): Promise<void> {
  const isAborted = () => options.abortIf?.() ?? false
  const releasing = releaseDevicePush(userId, { isSignedIn: options.isSignedIn ?? false, abortIf: isAborted })
  try {
    await cleanupUserData(userId, options, isAborted)
  } finally {
    await releasing
  }
}

async function cleanupUserData(
  userId: string,
  options: CleanupOptions,
  isAborted: () => boolean
): Promise<void> {
  let outcome: CleanupOutcome = "done"
  if (isValidUserId(userId)) {
    const timeoutMs = options.timeoutMs ?? USER_DB_DELETE_TIMEOUT_MS
    const locks = options.locks !== undefined ? options.locks : defaultLocks()
    try {
      await requestLockWithin(
        syncLockName(userId),
        timeoutMs,
        async () => {
          outcome = await deleteLockedUserDb(userId, timeoutMs, isAborted, options)
        },
        locks
      )
    } catch (cause) {
      if (!locks) throw cause
      console.error(`Failed to lock the user DB for cleanup: ${errorName(cause)}`)
      outcome = await leaveUserDb(userId, timeoutMs, isAborted, options)
    }
  } else if (isAborted()) {
    outcome = "aborted"
  }
  if (outcome === "aborted") return
  await clearRuntimeCaches()
  if (outcome === "done") clearLastKnownUser(userId)
}

/** aborted: 入り直していたのでやめた。sessionEnded: lastKnownUser を残して、次の起動で確かめ直す */
type CleanupOutcome = "done" | "aborted" | "sessionEnded"

/** 後始末のうち、同期のロックを取ってからすること */
async function deleteLockedUserDb(
  userId: string,
  timeoutMs: number,
  isAborted: () => boolean,
  { discardResetCopy = false, discardUnsent = false, ifLeft = "delete" }: CleanupOptions
): Promise<CleanupOutcome> {
  if (isAborted()) return "aborted"
  // セッション切れで残すことになったら、包みの写しは要る（lockUserDevice）。DB を消せば一緒に消える
  if (ifLeft === "sessionEnded") await removeKeys(userId, timeoutMs)
  else await dropKeys(userId, timeoutMs)
  // 鍵を消している間に入り直していたら、送っていない変更は残す（鍵は開き直せる）
  if (isAborted()) return "aborted"
  // DB を消せずに残るときも、確かめたとおり写しは消す
  if (discardResetCopy) await finishedWithin(removeResetCopy(userId), timeoutMs)
  const keep = !discardResetCopy && (await mayHaveResetCopy(userId, timeoutMs))
  // 破棄を選んでいなければ、ロックを待つ間にほかのタブが積んだ変更を、数えずに消さない
  const hasUnsent = ifLeft !== "delete" && (await mayHaveUnsentChanges(userId, timeoutMs))
  if (isAborted()) return "aborted"
  if (hasUnsent && ifLeft === "sessionEnded") {
    markSessionEnded(userId)
    return "sessionEnded"
  }
  if (!keep && !hasUnsent && (await deleteUserDbWithin(userId, timeoutMs))) {
    forgetPendingUserDbDeletion(userId)
    return "done"
  }
  if (isAborted()) return "aborted"
  if (keep && discardUnsent && (await discardUnsentChanges(userId, timeoutMs)) !== "done") return "sessionEnded"
  if (isAborted()) return "aborted"
  // 破棄を選んでいなければ、次の起動までにほかのタブが積んだ変更を、数えずに消さない
  addPendingUserDbDeletion(userId, { recheck: ifLeft !== "delete" })
  return "done"
}

/** 同期のロックを取れなかったとき: ほかのページが使っている DB は消さず、鍵（と、確かめた写し）だけを消す（#354 の D4） */
async function leaveUserDb(
  userId: string,
  timeoutMs: number,
  isAborted: () => boolean,
  { discardResetCopy = false, discardUnsent = false, ifLeft = "delete" }: CleanupOptions
): Promise<CleanupOutcome> {
  if (isAborted()) return "aborted"
  if (ifLeft === "sessionEnded") {
    markSessionEnded(userId)
    await removeKeys(userId, timeoutMs)
    return isAborted() ? "aborted" : "sessionEnded"
  }
  await dropKeys(userId, timeoutMs)
  if (isAborted()) return "aborted"
  // 写しを残すと、消し直しで飛ばされて、いつまでも残る
  if (discardResetCopy) await finishedWithin(removeResetCopy(userId), timeoutMs)
  // 写しのある DB は消し直しで飛ばされるので、送っていない変更はここで捨てる。1 つのトランザクションなので、
  // ロックを持つほかのページの途中に入っても壊れない（送信中の変更は、送られることがある）
  if (discardUnsent && (await mayHaveResetCopy(userId, timeoutMs))) {
    if (isAborted()) return "aborted"
    if ((await discardUnsentChanges(userId, timeoutMs)) !== "done") return "sessionEnded"
  }
  if (isAborted()) return "aborted"
  addPendingUserDbDeletion(userId, { recheck: ifLeft === "recount" })
  return "done"
}

/**
 * 消せなかったユーザー DB を消し直す（AuthProvider の最初の effect。D3）。
 * lastKnownUser のユーザーの DB は消さない（そのユーザーが再ログインして残した未送信の変更を消さないため）。
 * 同期のロックをすぐに取れたときだけ消し、取れなければ次の起動に回す（待たないので、起動は遅れない。#354）
 */
export async function retryPendingUserDbDeletion(
  timeoutMs: number = USER_DB_DELETE_TIMEOUT_MS,
  locks: LockManagerLike | null = defaultLocks()
): Promise<void> {
  for (const id of readPendingUserDbDeletion()) {
    // 前の ID に時間がかかる間に入り直していることがあるので、番が来てから確かめる
    if (!isDeletionPending(id)) continue
    if (!locks) {
      await retryUserDbDeletion(id, timeoutMs)
      continue
    }
    try {
      await locks.request(syncLockName(id), { ifAvailable: true }, async (lock) => {
        if (lock) await retryUserDbDeletion(id, timeoutMs)
      })
    } catch (cause) {
      console.error(`Failed to lock the user DB for deletion: ${errorName(cause)}`)
    }
  }
}

/** まだ消す記録にあり、入り直していないか（ほかのタブで入り直したときもわかるよう、毎回読む） */
function isDeletionPending(userId: string): boolean {
  return readPendingUserDbDeletion().includes(userId) && readLastKnownUser()?.id !== userId
}

async function retryUserDbDeletion(userId: string, timeoutMs: number): Promise<void> {
  if (!isDeletionPending(userId)) return
  await dropKeys(userId, timeoutMs)
  if (await mayHaveResetCopy(userId, timeoutMs)) return
  if (readIds(PENDING_USER_DB_DELETION_RECHECK_KEY).includes(userId)) {
    if (await mayHaveUnsentChanges(userId, timeoutMs)) return
  }
  if (!isDeletionPending(userId)) return
  if (await deleteUserDbWithin(userId, timeoutMs)) forgetPendingUserDbDeletion(userId)
}

export interface SweepOptions {
  /** ID ごとに、消す直前まで確かめる。true なら消さない（今のセッションのユーザーになったときなど） */
  abortIf?: (userId: string) => boolean
  /** 既定は navigator.locks（null なら何も消さない） */
  locks?: LockManagerLike | null
  timeoutMs?: number
}

/**
 * どの記録（今のユーザー・lastKnownUser・pendingUserDbDeletion）にも載っていないユーザー DB を消す（#311）。
 * lastKnownUser が壊れていたときや、消す記録が上限からこぼれたときに残る。セッションの有無を確かめてから呼ぶ。
 * 持ち主に知らせる手がかりがないので、送っていない変更か作り直しの写しがある（か、確かめられない）DB には何もせずに残す。
 * 同期のロックをすぐに取れなければ、ほかのページが使っているので残す
 */
export async function sweepUnrecordedUserDbs(
  currentUserId: string | null,
  { abortIf = () => false, locks = defaultLocks(), timeoutMs = USER_DB_DELETE_TIMEOUT_MS }: SweepOptions = {}
): Promise<void> {
  if (!locks || typeof indexedDB === "undefined") return
  // ほかのタブでログインしたときもわかるよう、毎回読む。ほかのタブが利用者を切り替えている間は、新しい利用者がまだ
  // lastKnownUser に載っていないので、このタブが見ている利用者と記録が合うときだけ消す
  const isKept = (id: string) => {
    const pending = readPendingUserDbDeletion()
    const isSettled =
      (readLastKnownUser()?.id ?? null) === currentUserId && (currentUserId === null || !pending.includes(currentUserId))
    return !isSettled || id === currentUserId || pending.includes(id) || abortIf(id)
  }
  let hasDeleted = false
  const prefix = userDbName("")
  const ids = (await Dexie.getDatabaseNames())
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length))
    .filter(isValidUserId)
  for (const id of ids) {
    if (isKept(id)) continue
    try {
      await locks.request(syncLockName(id), { ifAvailable: true }, async (lock) => {
        if (!lock || isKept(id)) return
        if ((await mayHaveResetCopy(id, timeoutMs)) || (await mayHaveUnsentChanges(id, timeoutMs)) || isKept(id)) return
        await dropKeys(id, timeoutMs)
        // 鍵を消している間に、開いたままのほかのタブが積んだ変更も消さない
        if ((await mayHaveUnsentChanges(id, timeoutMs)) || isKept(id)) return
        if (await deleteUserDbWithin(id, timeoutMs)) hasDeleted = true
      })
    } catch (cause) {
      console.error(`Failed to lock an unrecorded user DB: ${errorName(cause)}`)
    }
  }
  // 違うユーザーへの切り替えと同じく、前の人の画面のキャッシュも残さない
  if (hasDeleted) await clearRuntimeCaches()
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
          // サーバーの作業の後では、写せなかったときに、本人の包みが消えたグループの鍵を失う（#300）
          await saveGroupKeyResetCopy(getUserDb(userId), userId, key)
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
