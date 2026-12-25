import type { ShoppingMemosDB, SyncQueueItem } from "@/lib/db"
import { deleteMeta, getMeta, setMeta } from "@/lib/db/meta"
import { defaultLocks, requestLockWithin, SyncLockTimeoutError, type LockManagerLike } from "@/lib/db/syncLock"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import { REQUEST_LIMITS } from "@/shared/schemas/limits"
import {
  CLIENT_TOO_OLD,
  isCompoundOperationType,
  PUSH_REJECTIONS,
  pushRejectionOf,
  SYNC_PROTOCOL_VERSION,
  type SyncPullInput,
  type SyncPullOutput,
  type SyncPushInput,
  type SyncPushOutput,
  type SyncPushResult,
} from "@/shared/schemas/sync"
import { computeServerTimeOffset, createClock, type Clock } from "@/infrastructure/local/clock"
import { WritePlan } from "@/infrastructure/local/rowCipher"
import type { E2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import type { GroupKeyring } from "@/modules/e2ee/application/client/groupKeyring"
import { E1_PREFIX } from "@/shared/schemas/e2ee"
import { TABLE_OF, UNSENT_STATUSES, applyServerChanges, removeGroupData, type ServerChanges } from "./applyServerRows"
import { backfillCompoundPatch, needsCompoundBackfill } from "./backfillCompoundPatch"
import { INVALID_INPUT_ERROR, discardFailedOperation, listFailedOperations, type FailedOperationView } from "./failedOperations"
import {
  createRefusalSorter,
  groupsToConfirm,
  holdOperationsOf,
  isGoneGroupRefusal,
  pickOperations,
  resealQueue,
  sealGroupQueue,
  type QueueKeys,
} from "./groupQueue"
import type { GroupMigration } from "./groupMigration"
import { hasPersonalPlaintext, sealGroupRows, sealLocalRows, sealQueue, toStoredChanges } from "./personalValues"

/**
 * クライアントの同期エンジン（offline-support.md「SyncEngine」。#62 O6）
 *
 * - push: pending の操作を積んだ順に 100 件ずつ送る。applied / partial / conflict はキューから消し（partial と conflict は
 *   serverRow をローカルに反映）、rejected は failed にする。duplicate は reason（最初に処理したときの結果）で分ける
 * - pull: hasMore が false になるまでカーソルで取る。所属グループが変わったら、抜けたグループのデータを消してカーソルなしで取り直す
 * - ネットワークエラー・5xx は指数バックオフ（2 秒〜5 分）、401 はセッション切れで止まる、CLIENT_TOO_OLD でも止まる
 * - 同期は 1 本だけ（タブの中は実行中の Promise、タブ間は Web Locks）
 * - 個人の行の名前・メモ・購入場所は、端末の DB でもキューでも `e1.` のまま扱う（#299 の段階 4）。同期の前に、端末に残った
 *   平文を書き換え、push と pull の後に、サーバーに残った平文を暗号化し直す
 * - 鍵が閉じている間も push と pull を続ける。暗号の処理が要る操作は、鍵が開くまで送らずに待つ。受けた個人の行の平文は
 *   入れずに飛ばし、カーソルと同じトランザクションで印（heldPlaintext）を付け、鍵が開いた最初の同期で取り直す
 * - グループの鍵が合わない操作は、そのグループの分だけを待たせ、鍵がそろったら包み直して送る（#300。groupQueue.ts）
 * - メンバーが抜けたグループの鍵は push の前に入れ替え、平文のグループの切り替えは最後に進める（#300）
 */

/** 所属グループのキャッシュの行（identity.getGroups の結果。#62 O7） */
export interface GroupCacheRow {
  id: string
  name: string
  inviteCode?: string | null
  inviteEnabled?: boolean | null
  createdAt: Date | string
  updatedAt: Date | string
  memberCount?: number | null
}

export interface SyncTransport {
  push(input: SyncPushInput): Promise<SyncPushOutput>
  pull(input: SyncPullInput): Promise<SyncPullOutput>
  /** 所属グループの一覧（pull の後に groups のキャッシュを上書きする。#62 O7） */
  getGroups?(): Promise<GroupCacheRow[]>
}

export interface SyncEngineState {
  isOnline: boolean
  isSyncing: boolean
  pendingCount: number
  failedCount: number
  lastSyncAt: Date | null
  sessionExpired: boolean
  clientTooOld: boolean
  /** 期限までに同期を始められなかった（端末の DB を読めない・ロックを取れない。#354）。始められたら false に戻る */
  stuck: boolean
}

/** 個人のデータの暗号化（#299） */
export type SyncE2ee = Pick<E2eeSession, "begin" | "recheck" | "isMigrated" | "migrate" | "closedGeneration">

/** グループのデータの鍵束（#300） */
export type SyncGroupKeys = Pick<GroupKeyring, "load" | "getView" | "memberGroups" | "observe" | "noteKeys" | "refresh">

/** 退出の後の鍵の入れ替え（groupRotation.ts）と、平文のグループの切り替え（groupMigration.ts）。#300 */
export interface SyncGroupWork extends GroupMigration {
  rotate(shouldStop: () => boolean): Promise<void>
}

/**
 * 1 回の同期で使う鍵。鍵が閉じていれば key は null。
 * sealing が false なら、まだ暗号化を始められないので平文で送る（鍵が閉じているときは、いつも true）
 */
type SyncCipher = { key: ValueKey | null; generation: number; sealing: boolean }

export interface SyncEngineOptions {
  db: ShoppingMemosDB
  transport: SyncTransport
  /** 暗号化しないのは、テストで null を渡したときだけ（渡し忘れて平文を送らないよう、省略できない） */
  e2ee: SyncE2ee | null
  /**
   * 作り直しの写しの書き戻しと更新（resetCopy.ts。#299 の 3.7）と、グループの鍵の包み直し（groupKeyResetCopy.ts。#300）。
   * 同期のロックの中で呼ぶ
   */
  resetCopy?: {
    restore(key: ValueKey): Promise<void>
    refresh(key: ValueKey): Promise<void>
    rewrapGroupKeys?(key: ValueKey): Promise<void>
  }
  /** グループの鍵束（#300）。なければ、暗号化したグループの値は「（読めない値）」のまま */
  groupKeys?: SyncGroupKeys
  /** なければ、鍵の入れ替えと切り替えはしない（ほかの端末がしたものは受け取る） */
  groupWork?: SyncGroupWork
  /** Web Locks の名前（ユーザーごと） */
  lockName: string
  clock?: Clock
  /** 既定は navigator.locks（null で使わない） */
  locks?: LockManagerLike | null
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
  /**
   * 1 回の sync() の間に、conflict でサーバーの行で端末の行を置き換えた件数（1 以上のときだけ、終わりに 1 回呼ぶ。
   * サーバーの行のない conflict は数えない。#62 O9 の D9）
   */
  onConflictBatch?: (count: number) => void
}

export const BACKOFF_MIN_MS = 2_000
export const BACKOFF_MAX_MS = 5 * 60_000
/** ローカルへの書き込み後、push するまでのデバウンス */
export const PUSH_DEBOUNCE_MS = 2_000
/** 同期を始める前の、端末の DB の読みとロックをそれぞれ待つ長さ（ほかのタブが普通に同期しているだけのこともあるので長め。#354） */
export const SYNC_START_TIMEOUT_MS = 10_000
/** 期限までに始められなかった同期を、やり直すまでの長さ */
export const STUCK_RETRY_MS = 30_000

/**
 * - invalid: 入力の中身で拒否された（400 BAD_REQUEST・413）。push は分けて送り直し、1 件で拒否された操作だけを failed にする
 * - retry: ネットワークエラー・5xx・429 と、そのほかの 4xx（WAF の 403、デプロイの切り替わりの 404・405 など、
 *   どの操作が悪いのかに関係なく全体が拒否されるもの）。failed にせず、バックオフで再試行する
 */
type ErrorKind = "retry" | "auth" | "tooOld" | "invalid"

function httpStatusOf(error: unknown): number | undefined {
  const e = error as { data?: { httpStatus?: number }; meta?: { response?: { status?: number } } } | null
  // tRPC の形でないエラーのレスポンス（request-limits.ts の 413 / 400 など）は data がないので、HTTP の状態を見る
  return e?.data?.httpStatus ?? e?.meta?.response?.status
}

export function classifySyncError(error: unknown): ErrorKind {
  const code = (error as { data?: { code?: string } } | null)?.data?.code
  const status = httpStatusOf(error)
  if (code === "UNAUTHORIZED" || status === 401) return "auth"
  if (code === "PRECONDITION_FAILED" && error instanceof Error && error.message.includes(CLIENT_TOO_OLD)) return "tooOld"
  if (code === "BAD_REQUEST" || code === "PAYLOAD_TOO_LARGE" || status === 400 || status === 413) return "invalid"
  return "retry"
}

class SyncStop extends Error {
  constructor(readonly kind: ErrorKind, readonly original: unknown) {
    super(original instanceof Error ? original.message : String(original))
  }
}

/** 鍵が使えなくなったので、同期をここでやめる（失敗ではない。鍵を開き直すと、また始まる） */
class KeyUnusable extends Error {}

/** 1 回送るまでに、キューを書き換え直す回数の上限（ほかのタブが積むたびに 1 回ふえる） */
const MAX_REWRITES = 50

export class SyncEngine {
  private state: SyncEngineState = {
    isOnline: typeof navigator === "undefined" ? true : (navigator.onLine ?? true),
    isSyncing: false,
    pendingCount: 0,
    failedCount: 0,
    lastSyncAt: null,
    sessionExpired: false,
    clientTooOld: false,
    stuck: false,
  }
  private readonly listeners = new Set<() => void>()
  private readonly clock: Clock
  private running: Promise<void> | null = null
  private rerun = false
  private stopped = false
  private attempt = 0
  private retryTimer: unknown = null
  private debounceTimer: unknown = null
  /** 今の sync() の間に置き換えた conflict の件数 */
  private replacedConflicts = 0
  /** 断られてから、状態と鍵をまだ取り直せていないグループ */
  private unconfirmedGroups = new Set<string>()
  /** 今の push で、グループの鍵が合わずに断られた操作があったか */
  private hasGroupRefusals = false
  /** 今の sync() の間に、待たせていた操作を送るためにやり直したか（1 回だけ） */
  private hasRerunForGroups = false

  constructor(private readonly options: SyncEngineOptions) {
    this.clock = options.clock ?? createClock()
  }

  getState = (): SyncEngineState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getClock(): Clock {
    return this.clock
  }

  private setState(patch: Partial<SyncEngineState>): void {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((listener) => listener())
  }

  /** 保存してある時計のずれ・最終同期を読み込む（stop の後に呼ぶと、また動く） */
  async start(): Promise<void> {
    this.stopped = false
    const [offset, lastSyncAt] = await Promise.all([
      getMeta(this.options.db, "serverTimeOffset"),
      getMeta(this.options.db, "lastSyncAt"),
    ])
    if (offset !== undefined) this.clock.setOffset(offset)
    this.setState({ lastSyncAt: lastSyncAt ? new Date(lastSyncAt) : null })
    await this.refreshCounts()
  }

  /**
   * 止める。予約したタイマーを消し、実行中の同期のループが終わるのを待つ（#232）。
   * 待たない書き込み（時計のずれの保存・件数の数え直し）までは待たない。止めた後のそれらの失敗は黙って拾う
   */
  stop(): Promise<void> {
    this.stopped = true
    this.clearTimer("retryTimer")
    this.clearTimer("debounceTimer")
    // 同期の失敗は sync() を呼んだ側が受け取る。ここでは終わるのを待つだけにする
    return this.running ? this.running.catch(() => {}) : Promise.resolve()
  }

  setOnline(isOnline: boolean): void {
    this.setState({ isOnline })
  }

  /** ローカルへの書き込みの後に呼ぶ（2 秒のデバウンスで同期する） */
  requestSync(): void {
    this.background(this.refreshCounts())
    this.clearTimer("debounceTimer")
    this.debounceTimer = this.timer(() => this.background(this.sync()), PUSH_DEBOUNCE_MS)
  }

  /** push → pull。実行中に呼ばれたら、終わった後にもう 1 回だけ流す */
  sync(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.running) {
      this.rerun = true
      return this.running
    }
    this.running = this.loop()
    return this.running
  }

  private async loop(): Promise<void> {
    this.setState({ isSyncing: true })
    this.replacedConflicts = 0
    this.hasRerunForGroups = false
    try {
      do {
        this.rerun = false
        // 始められなければ、待つ間に呼ばれた sync() の分も、30 秒後の予約に任せる
        if (!(await this.startWithin(() => this.runOnce()))) break
        // 件数の数え直しも繰り返しの判定の前にする。数え直しの間に呼ばれた sync() の rerun を取りこぼさないため（#232）。
        // 失敗しても同期は失敗にしない（止めた後に DB が閉じられたときなど）
        await this.refreshCounts().catch((error) => this.reportBackgroundError(error))
      } while (this.rerun && !this.stopped)
    } finally {
      // 繰り返しの判定から running を空にするまでの間に await を挟まない（間に呼ばれた sync() が rerun だけ立てて消えないように）
      this.running = null
      this.setState({ isSyncing: false })
      const replaced = this.replacedConflicts
      this.replacedConflicts = 0
      if (replaced > 0) this.options.onConflictBatch?.(replaced)
    }
  }

  /**
   * 端末の DB を読めて、ロックを取れたら動かす。それぞれ期限まで待ち、過ぎたら動かさずに false（#354）。
   * ロックを取った後は打ち切らない
   */
  private async startWithin(fn: () => Promise<void>): Promise<boolean> {
    const locks = this.options.locks !== undefined ? this.options.locks : defaultLocks()
    // DB を開けないままロックを取ると、ロックを持って待ち続け、ほかのページの同期まで止める
    if (!(await this.isDbReadable())) return this.giveUpStart()
    try {
      await this.withLock(fn, locks)
      return true
    } catch (error) {
      if (error instanceof SyncLockTimeoutError) return this.giveUpStart()
      throw error
    }
  }

  private withLock(fn: () => Promise<void>, locks: LockManagerLike | null): Promise<void> {
    const work = () => {
      if (this.state.stuck) this.setState({ stuck: false })
      return fn()
    }
    return requestLockWithin(this.options.lockName, SYNC_START_TIMEOUT_MS, work, locks)
  }

  /**
   * 端末の DB を期限までに読めるか。読みの失敗（期限以外）は、ここでは見ずに同期に任せる。
   * db.open() は使わない（ログアウトで閉じた接続を開き直し、消した DB を作り直すため）
   */
  private async isDbReadable(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), SYNC_START_TIMEOUT_MS)
    })
    const settled = () => true
    try {
      return await Promise.race([getMeta(this.options.db, "lastSyncAt").then(settled, settled), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  /** この回の同期をやめ、30 秒後のやり直しを 1 つだけ予約する。オフラインとは数えず、バックオフの回数も増やさない */
  private giveUpStart(): false {
    if (this.stopped) return false
    this.setState({ stuck: true })
    this.clearTimer("retryTimer")
    this.retryTimer = this.timer(() => this.background(this.sync()), STUCK_RETRY_MS)
    return false
  }

  private async runOnce(): Promise<void> {
    if (this.stopped || this.state.sessionExpired || this.state.clientTooOld) return
    this.clearTimer("retryTimer")
    const { db, e2ee, resetCopy, groupKeys } = this.options
    try {
      const cipher = e2ee ? await this.beginCipher(e2ee) : null
      if (e2ee && !cipher) return
      const key = cipher?.key ?? null
      // ほかのタブが受け取ったグループの鍵も使えるように、端末の写しから読み直す
      await groupKeys?.load()
      // 端末の行の書き換えや、写しの書き戻し・更新ができなくても（回数の上限・容量など）、ほかの同期は止めない。
      // 端末の行も前の写しも残っているので、最後に再試行を予約する
      let localError: unknown = null
      const keepLocalError = (error: unknown) => {
        localError ??= error
      }
      if (key && cipher?.sealing) await sealLocalRows(db, key, () => this.stopped).catch(keepLocalError)
      if (key && cipher?.sealing && !this.stopped) await resetCopy?.restore(key).catch(keepLocalError)
      if (key && !this.stopped) await resetCopy?.rewrapGroupKeys?.(key).catch(keepLocalError)
      // グループの鍵を取れなくても、個人とほかのグループの同期は止めない。最後に再試行を予約する
      await this.confirmGroups(cipher).catch(keepLocalError)
      await this.rotateGroups(cipher).catch(keepLocalError)
      this.hasGroupRefusals = false
      await this.push(cipher)
      if (this.hasGroupRefusals && !this.stopped) {
        // 送ってみて、鍵が入れ替わった・メンバーが抜けたと分かった。鍵を取り直して、もう一度だけ送る
        await this.confirmGroups(cipher).catch(keepLocalError)
        await this.rotateGroups(cipher).catch(keepLocalError)
        await this.push(cipher)
      }
      await this.pull(cipher)
      if (!this.stopped) await this.refreshGroupKeys([...this.unconfirmedGroups]).catch(keepLocalError)
      // 送るものがなく、pull で初めてメンバーが抜けたと分かった（外した直後の同期など）
      await this.rotateGroups(cipher).catch(keepLocalError)
      if (groupKeys && !this.hasRerunForGroups && !this.stopped && (await this.hasSendable(cipher))) {
        // pull の後に届いた鍵や状態で、待たせていた操作を送れるようになった
        this.hasRerunForGroups = true
        this.rerun = true
      }
      if (key && !this.stopped) await resetCopy?.refresh(key).catch(keepLocalError)
      let migration: { error: unknown } | null = null
      if (e2ee && key && cipher?.sealing && !this.stopped) {
        // 個人のデータの移行が進まなくても、始まっているグループの切り替えは続ける
        migration = await e2ee.migrate(() => this.stopped).then(() => null, (error: unknown) => ({ error }))
        await this.switchGroups(e2ee, cipher, keepLocalError)
      }
      await this.refreshPlainGroupNames().catch(keepLocalError)
      if (migration) throw migration.error
      // push と pull はできたので、端末の中の失敗（容量など）をオフラインとは数えない
      this.setState({ isOnline: true })
      if (localError !== null) return this.handleError(classifySyncError(localError), localError, true)
      this.attempt = 0
    } catch (error) {
      if (error instanceof KeyUnusable) return
      if (error instanceof SyncStop) this.handleError(error.kind, error.original)
      else this.handleError(classifySyncError(error), error)
    }
  }

  private handleError(kind: ErrorKind, error: unknown, reached = false): void {
    if (kind === "auth") return this.setState({ sessionExpired: true })
    if (kind === "tooOld") return this.setState({ clientTooOld: true })
    if (kind === "retry") {
      // 止めた後に失敗した（DB が閉じられたなど）ときは、再試行を予約しない（#232）
      if (this.stopped) return
      // レスポンスが届かなかった（HTTP の状態がない）ときだけ、オフラインとみなす
      if (!reached && httpStatusOf(error) === undefined) this.setState({ isOnline: false })
      const delay = Math.min(BACKOFF_MIN_MS * 2 ** this.attempt, BACKOFF_MAX_MS)
      this.attempt += 1
      this.retryTimer = this.timer(() => this.background(this.sync()), delay)
      return
    }
    console.error("Sync failed:", error)
  }

  // ---- 暗号化（#299） ----

  /** この同期で使う鍵。暗号化を始めた利用者なら、鍵が閉じていても同期する。同期できなければ null */
  private async beginCipher(e2ee: SyncE2ee): Promise<SyncCipher | null> {
    const opened = await e2ee.begin()
    if (opened) return { ...opened, generation: opened.key.version }
    const generation = e2ee.closedGeneration()
    return generation === null ? null : { key: null, generation, sealing: true }
  }

  /**
   * 応答の鍵の世代が手元の鍵と違う（か、outdated）なら、鍵を確かめ直す。前の版のサーバーは世代を返さない。
   * 鍵が閉じていれば確かめられないので、同期だけをやめる（端末の行は、鍵の読み戻しの後に EncryptionGate が片づける）
   */
  private async isKeyUsable(
    cipher: SyncCipher | null,
    generation: number | null | undefined,
    outdated = false
  ): Promise<boolean> {
    if (!cipher || (!outdated && (generation === undefined || generation === cipher.generation))) return true
    return cipher.key !== null && this.options.e2ee!.recheck()
  }

  /** サーバーの行を、端末の DB に入れる形にする（反映のトランザクションの前に呼ぶ）。held は、飛ばした平文があるか */
  private async storedChanges<T extends Partial<ServerChanges>>(
    cipher: SyncCipher | null,
    changes: T
  ): Promise<{ changes: T; held: boolean }> {
    const { db, e2ee, groupKeys } = this.options
    if (!cipher || !e2ee) return { changes, held: false }
    // 移行済みのはずなのに平文が来た。グループが消えて、移行済みでなくなったのかもしれない
    if (cipher.key && e2ee.isMigrated() && (await hasPersonalPlaintext(db, changes)) && !(await e2ee.recheck())) {
      throw new KeyUnusable()
    }
    const groups = groupKeys?.getView() ?? null
    const stored = await toStoredChanges(db, changes, { ...cipher, migrated: e2ee.isMigrated(), groups })
    // 行を入れる前に伝える（入れた後に止まると、カーソルが進んで、知らない鍵に気づけないため）
    if (stored.goneKeyIds.length > 0) await groupKeys?.noteKeys(stored.goneKeyIds)
    return stored
  }

  // ---- グループの鍵が合わない操作（#300。groupQueue.ts） ----

  private queueKeys(cipher: SyncCipher | null): QueueKeys {
    return {
      groups: this.options.groupKeys?.getView() ?? null,
      personal: cipher?.sealing ? cipher.key : null,
      unconfirmed: this.unconfirmedGroups,
    }
  }

  /** 送れない操作のあるグループの、状態と鍵を取り直す */
  private async confirmGroups(cipher: SyncCipher | null): Promise<void> {
    const groupIds = await groupsToConfirm(this.options.db, this.queueKeys(cipher))
    if (groupIds.length === 0) this.unconfirmedGroups = new Set()
    else await this.refreshGroupKeys(groupIds)
  }

  /** 取り直せなかったグループは覚えて、その操作を待たせたままにする */
  private async refreshGroupKeys(groupIds: readonly string[]): Promise<void> {
    const unconfirmed = new Set(groupIds)
    this.unconfirmedGroups = unconfirmed
    await this.options.groupKeys?.refresh(groupIds, (groupId) => unconfirmed.delete(groupId))
  }

  /** メンバーが抜けたグループの鍵を入れ替える（待っているグループがなければ通信しない） */
  private async rotateGroups(cipher: SyncCipher | null): Promise<void> {
    if (cipher?.key && !this.stopped) await this.options.groupWork?.rotate(() => this.stopped)
  }

  /** 平文のグループを、暗号化したグループに切り替える（groupMigration.ts）。どの段も、失敗してもほかを止めない */
  private async switchGroups(
    e2ee: SyncE2ee,
    cipher: SyncCipher,
    keepError: (error: unknown) => void
  ): Promise<void> {
    const { db, groupKeys, groupWork } = this.options
    if (!groupKeys || !groupWork) return
    const shouldStop = () => this.stopped
    if (e2ee.isMigrated() && !this.stopped) await groupWork.startGroups(shouldStop).catch(keepError)
    // ほかのタブやほかの端末が始めた後に積まれた平文もあるので、始まっているグループは毎回見る
    const isStarted = groupKeys.memberGroups().some(({ state }) => state !== "plain")
    if (!isStarted || this.stopped) return
    await sealGroupRows(db, groupKeys.getView(), shouldStop).catch(keepError)
    if (!this.stopped) await sealGroupQueue(db, this.queueKeys(cipher)).catch(keepError)
    if (!this.stopped) await groupWork.finishGroups(shouldStop, () => this.refreshGroupCache()).catch(keepError)
  }

  /** 送れる操作が残っているか */
  private async hasSendable(cipher: SyncCipher | null): Promise<boolean> {
    const { db } = this.options
    const keys = this.queueKeys(cipher)
    const picked = await db.transaction("r", [db.syncQueue, db.lists, db.listItems, db.items, db.tags], () =>
      pickOperations(db, 1, cipher, keys)
    )
    return picked === null || picked.length > 0
  }

  // ---- push ----

  private async push(cipher: SyncCipher | null): Promise<void> {
    const { db } = this.options
    const sealing = cipher?.sealing ?? false
    // 前の実行が途中で止まって送信中のまま残った操作を戻す（ロックの中なので、ほかに送信中のものはない）
    await db.syncQueue.where("status").equals("inflight").modify({ status: "pending" })
    // 入力ごと拒否されたら、半分ずつに分けて送り直し、1 件で拒否されたものだけを failed にする
    let limit: number = REQUEST_LIMITS.pushOperations
    let rewrites = 0
    for (;;) {
      if (this.stopped) return
      if (cipher?.key && sealing) await sealQueue(db, cipher.key)
      const keys = this.queueKeys(cipher)
      await resealQueue(db, keys)
      // 取り出しと inflight への変更は 1 つのトランザクションにする（間に積まれた操作が、送る前の pending の操作に
      // まとめられて、送らずに消えるのを防ぐ。inflight の操作は圧縮の対象から外れる）
      const plan = new WritePlan()
      const { groups } = keys
      const takeBatch = async (): Promise<SyncQueueItem[] | null> => {
        const pending = await pickOperations(db, limit, cipher, keys)
        if (pending === null) return null
        // 版 2 の前のアプリが積んだ完了・取り消しに itemIds を補い、キューにも書き戻す（#298 の D4）
        // （Dexie の要求を挟まない await はトランザクションを閉じうるので、補う操作だけを待つ）
        const prepared: SyncQueueItem[] = []
        for (const op of pending) {
          const patch = needsCompoundBackfill(op)
            ? await backfillCompoundPatch(db, op, (name, rows, groupOf) =>
                cipher ? plan.open({ personal: cipher.key, groups }, name, rows, groupOf) : [...rows]
              )
            : op.patch
          prepared.push(patch === op.patch ? op : { ...op, patch })
        }
        // attempted: 送った印。レスポンスが届かずに pending に戻しても、圧縮の対象にしない（サーバーで処理済みかもしれない）
        await db.syncQueue.bulkPut(prepared.map((op) => ({ ...op, status: "inflight" as const, attempted: true })))
        return prepared
      }
      const batch = await plan.run(() =>
        db.transaction("rw", [db.syncQueue, db.lists, db.listItems, db.items, db.tags], takeBatch)
      )
      if (batch === null) {
        // 書き換えても送れる形にならない操作があっても、ロックを持ったまま回り続けない。残りは次の同期で送る
        rewrites += 1
        if (rewrites <= MAX_REWRITES) continue
        console.error("Sync push stopped: queued operations kept changing before they could be sent")
        return
      }
      rewrites = 0
      if (batch.length === 0) return
      const ids = batch.map((op) => op.id)

      let output: SyncPushOutput
      const sentAt = Date.now()
      try {
        output = await this.options.transport.push({
          protocolVersion: SYNC_PROTOCOL_VERSION,
          operations: batch.map(toPushOperation),
        })
      } catch (error) {
        const kind = classifySyncError(error)
        if (kind === "invalid" && batch.length > 1) {
          await db.syncQueue.where("id").anyOf(ids).modify({ status: "pending" })
          limit = Math.ceil(batch.length / 2)
          continue
        }
        if (kind === "invalid") {
          // 1 件だけで入力ごと拒否された操作は、送り直しても通らない。failed にして、残りを続けて送る
          console.error("Sync push rejected:", error)
          // エラーの文そのもの（入力の検証の詳細）は保存しない。表示は固定の文言にする（failedOperations）
          await db.syncQueue.update(ids[0], { status: "failed", lastError: INVALID_INPUT_ERROR })
          await deleteMeta(db, "cursor")
          limit = REQUEST_LIMITS.pushOperations
          continue
        }
        await db.syncQueue.where("id").anyOf(ids).modify((op) => {
          op.status = "pending"
          op.retryCount += 1
        })
        throw new SyncStop(kind, error)
      }
      this.updateOffset(output.serverTime, sentAt)
      // 消えたグループの鍵の値への断りは、個人の鍵とは関係がない（#300）
      const goneRefusals = new Set(
        batch.filter((op) => isGoneGroupRefusal(op, output.results.find((r) => r.opId === op.id)?.reason)).map(({ id }) => id)
      )
      const outdated = output.results.some(
        (r) => pushRejectionOf(r.reason) === PUSH_REJECTIONS.keyOutdated && !goneRefusals.has(r.opId)
      )
      if (!(await this.isKeyUsable(cipher, output.e2eeGeneration, outdated))) {
        // 結果は残すが、解けない行で端末の値を上書きしない。鍵を開き直した後に、最初から取り直す
        await this.applyPushResults(null, batch, output.results.map((r) => ({ ...r, serverRow: undefined })))
        await deleteMeta(db, "cursor")
        throw new KeyUnusable()
      }
      const processed = await this.applyPushResults(cipher, batch, output.results)
      await this.refreshCounts()
      if (processed === 0) {
        // 1 件も結果が返らなかった。同じ操作を送り続けないよう、バックオフして再試行する
        throw new SyncStop("retry", Object.assign(new Error("push の結果が返りませんでした"), { data: { httpStatus: 500 } }))
      }
    }
  }

  /** 結果を反映し、処理できた（pending に戻さなかった）件数を返す */
  private async applyPushResults(
    cipher: SyncCipher | null,
    batch: SyncQueueItem[],
    received: SyncPushResult[]
  ): Promise<number> {
    const { db } = this.options
    const entityOf = new Map(batch.map((op) => [op.id, op.entity]))
    const results: SyncPushResult[] = []
    let held = false
    for (const result of received) {
      const entity = entityOf.get(result.opId)
      if (!entity || !result.serverRow) {
        results.push(result)
        continue
      }
      const table = TABLE_OF[entity]
      const received: Partial<ServerChanges> = { [table]: [result.serverRow] }
      const stored = await this.storedChanges(cipher, received)
      held ||= stored.held
      results.push({ ...result, serverRow: stored.changes[table]!.at(0) })
    }
    const byOpId = new Map(results.map((r) => [r.opId, r]))
    const done: string[] = []
    const rows: SyncPushResult[] = []
    let retried = 0
    let refetch = false
    const scopeOfRefusal = createRefusalSorter(db)
    await db.transaction("rw", [db.syncQueue, db.tags, db.items, db.lists, db.listItems, db.meta], async () => {
      if (held) await setMeta(db, "heldPlaintext", true)
      for (const op of batch) {
        const result = byOpId.get(op.id)
        const outcome = result ? pushOutcome(result) : "retry"
        if (outcome === "retry") {
          retried += 1
          await db.syncQueue.update(op.id, { status: "pending" })
        } else if (outcome === "failed") {
          const refused = this.options.groupKeys ? await scopeOfRefusal(op, result?.reason) : null
          if (refused) {
            this.hasGroupRefusals = true
            if (refused.groupId) this.unconfirmedGroups.add(refused.groupId)
            // 前の版のアプリが積んだ操作にはグループの ID がない。行が消えた後でも見分けられるよう、ここで付ける
            const { groupId } = refused
            await db.syncQueue.update(op.id, { status: "waitingForKey", ...(groupId ? { groupId, groupScoped: true } : {}) })
            continue
          }
          refetch = true
          await db.syncQueue.update(op.id, { status: "failed", lastError: result?.reason ?? result?.status })
        } else {
          done.push(op.id)
          if (result?.status === "duplicate") refetch = true
          // 完了・取り消しの conflict（#298）: 端末はカタログの商品とリストの商品も書き換えているが、serverRow はリストの行だけ。
          // サーバーのそれらの行は変わっていないので、差分の pull では戻らない。最初から取り直して、サーバーの行に戻す
          if (result?.status === "conflict" && isCompoundOperationType(op.type)) refetch = true
          if (result?.serverRow && (result.status === "partial" || result.status === "conflict")) rows.push(result)
        }
      }
      await db.syncQueue.bulkDelete(done)
      const opOf = new Map(batch.map((op) => [op.id, op]))
      for (const result of rows) {
        const op = opOf.get(result.opId)!
        await applyServerChanges(db, { [TABLE_OF[op.entity]]: [result.serverRow!] })
      }
    })
    // 再送（duplicate）と拒否（failed）と完了・取り消しの conflict のときは、カーソルを捨てて次の pull を最初から取る。
    // 未送信の間に pull が飛ばした行（applyServerRows）は、push が applied なら updated_at が上がって次の差分で届くが、
    // 再送・拒否ではサーバーの行が変わらず、カーソルの後ろに残ったままになるため（どちらもまれ）
    if (refetch) await deleteMeta(db, "cursor")
    this.replacedConflicts += rows.filter((result) => result.status === "conflict").length
    return batch.length - retried
  }

  // ---- pull ----

  private async pull(cipher: SyncCipher | null): Promise<void> {
    const { db } = this.options
    let previousGroups = await getMeta(db, "groupIds")
    // カーソルと印は同じトランザクションで読む（間に破棄が入ると、古いカーソルと新しい印の組になるため）
    let [cursor, epoch] = await db.transaction("rw", db.meta, async () => {
      // 鍵が閉じている間に飛ばした平文を、最初から取り直す。鍵が開いていれば印は付かないので、取り直すのは
      // 鍵が開いた最初の 1 回だけ。途中で止まっても、カーソルがないか、取り直した所までなので、続きから取れる
      if (cipher?.key && (await getMeta(db, "heldPlaintext"))) {
        await deleteMeta(db, "cursor")
        await deleteMeta(db, "heldPlaintext")
      }
      return Promise.all([getMeta(db, "cursor"), getMeta(db, "cursorEpoch")])
    })
    for (;;) {
      if (this.stopped) return
      const sentAt = Date.now()
      let page: SyncPullOutput
      try {
        page = await this.options.transport.pull({ cursor, protocolVersion: SYNC_PROTOCOL_VERSION })
      } catch (error) {
        // 壊れたカーソル（BAD_REQUEST）は捨てて、次の同期でカーソルなしで取り直す
        if (cursor !== undefined && classifySyncError(error) === "invalid") await deleteMeta(db, "cursor")
        throw error
      }
      this.updateOffset(page.serverTime, sentAt)
      if (!(await this.isKeyUsable(cipher, page.e2eeGeneration))) throw new KeyUnusable()

      // 所属はページごとに変わりうるので、毎ページ、直前に保存した一覧と比べる
      if (previousGroups) {
        const current = new Set(page.memberships.groupIds)
        const removed = previousGroups.filter((id) => !current.has(id))
        const changed = removed.length > 0 || current.size !== previousGroups.length
        const groups = this.options.groupKeys?.getView()
        if (groups) await holdOperationsOf(db, groups, removed)
        await removeGroupData(db, removed)
        if (changed && cursor !== undefined) {
          // グループの削除で FK が SET NULL になった行は updated_at が変わらないので、カーソルなしで取り直す（O5）。
          // 先にカーソルを捨てる（groupIds だけ保存されて止まると、次の pull が古いカーソルの差分だけを取る）
          await deleteMeta(db, "cursor")
          await setMeta(db, "groupIds", page.memberships.groupIds)
          previousGroups = page.memberships.groupIds
          cursor = undefined
          continue
        }
      }

      // 行を入れる前に覚える（切り替え済みと知ったグループの平文を、読める値として入れないため）
      await this.options.groupKeys?.observe(page.memberships.groupIds, page.groupStates)
      const { changes, held } = await this.storedChanges(cipher, page.changes)
      await applyServerChanges(db, changes)
      // 取っている間にカーソルが外から捨てられていたら（破棄。D8）、書かずに最初から取り直す
      const discarded = await db.transaction("rw", db.meta, async () => {
        if (held) await setMeta(db, "heldPlaintext", true)
        if ((await getMeta(db, "cursorEpoch")) !== epoch) return true
        await setMeta(db, "cursor", page.nextCursor)
        await setMeta(db, "groupIds", page.memberships.groupIds)
        return false
      })
      if (discarded) {
        epoch = await getMeta(db, "cursorEpoch")
        cursor = undefined
        continue
      }
      previousGroups = page.memberships.groupIds
      cursor = page.nextCursor
      if (!page.hasMore) break
    }
    await this.refreshGroupCache()
    const now = this.clock.now()
    await setMeta(db, "lastSyncAt", now.toISOString())
    this.setState({ lastSyncAt: now })
  }

  /**
   * 所属グループの一覧で groups のキャッシュを上書きする（openspec の sync「所属グループのキャッシュ」）
   * 取得に失敗しても同期は失敗にせず、前のキャッシュを残す。getGroups は ownerId を返さないので空にする（表示だけに使う）
   */
  private async refreshGroupCache(): Promise<void> {
    const { transport } = this.options
    if (!transport.getGroups) return
    let rows: GroupCacheRow[]
    try {
      rows = await transport.getGroups()
    } catch (error) {
      console.warn("Group cache refresh failed:", error)
      return
    }
    await this.saveGroupCache(rows)
  }

  /**
   * 切り替え済みと知ったグループの名前が、写しでは平文のままなら取り直す（そのままだと「読めない値」と出る。#300）。
   * 自分で切り替えたときも、pull の後にほかの端末が切り替えたと知ったときも、ここで直る。取れなければ失敗にして再試行させる
   */
  private async refreshPlainGroupNames(): Promise<void> {
    const { db, transport, groupKeys } = this.options
    if (!groupKeys || !transport.getGroups || this.stopped) return
    const view = groupKeys.getView()
    const isOutdated = (await db.groups.toArray()).some(({ id, name }) => view.isEncrypted(id) && !name.startsWith(E1_PREFIX))
    if (isOutdated) await this.saveGroupCache(await transport.getGroups())
  }

  private async saveGroupCache(rows: readonly GroupCacheRow[]): Promise<void> {
    const { db } = this.options
    const ids = new Set(rows.map((r) => r.id))
    await db.transaction("rw", db.groups, async () => {
      const stale = (await db.groups.toCollection().primaryKeys()).filter((id) => !ids.has(id))
      await db.groups.bulkDelete(stale)
      await db.groups.bulkPut(
        rows.map((r) => ({
          id: r.id,
          name: r.name,
          ownerId: "",
          inviteCode: r.inviteCode ?? undefined,
          inviteEnabled: r.inviteEnabled ?? undefined,
          createdAt: new Date(r.createdAt),
          updatedAt: new Date(r.updatedAt),
          memberCount: r.memberCount ?? 0,
        }))
      )
    })
  }

  // ---- 送信できなかった変更（#62 O9 の D8） ----

  /** 送信できなかった変更の一覧（積んだ順）。key は開いている個人の鍵（閉じていれば null。暗号化した名前を解いて出す。#299） */
  listFailed(key: ValueKey | null = null): Promise<FailedOperationView[]> {
    return listFailedOperations(this.options.db, key, this.options.groupKeys?.getView() ?? null)
  }

  /**
   * 送信できなかった変更を破棄し（端末の DB はオフラインでも先に変わる）、件数を数え直して同期する。
   * 同期は待たない（オフラインのときに画面を待たせない）
   */
  async discardFailed(opId: string): Promise<void> {
    await discardFailedOperation(this.options.db, opId)
    await this.refreshCounts()
    this.background(this.sync())
  }

  // ---- 補助 ----

  private updateOffset(serverTime: string, sentAt: number): void {
    const offset = computeServerTimeOffset(serverTime, sentAt, Date.now())
    this.clock.setOffset(offset)
    this.background(setMeta(this.options.db, "serverTimeOffset", offset))
  }

  private async refreshCounts(): Promise<void> {
    const { db } = this.options
    const [pendingCount, failedCount] = await Promise.all([
      db.syncQueue.where("status").anyOf(UNSENT_STATUSES).count(),
      db.syncQueue.where("status").equals("failed").count(),
    ])
    if (pendingCount !== this.state.pendingCount || failedCount !== this.state.failedCount) {
      this.setState({ pendingCount, failedCount })
    }
  }

  /** 待たない処理の失敗を拾う（拾わないと Unhandled Rejection になる。#232） */
  private background(promise: Promise<unknown>): void {
    promise.catch((error) => this.reportBackgroundError(error))
  }

  /** 止めた後の失敗（閉じた DB への読み書き）は想定内なので出さない */
  private reportBackgroundError(error: unknown): void {
    if (!this.stopped) console.error("Sync failed:", error)
  }

  private timer(callback: () => void, ms: number): unknown {
    return (this.options.setTimer ?? setTimeout)(callback, ms)
  }

  private clearTimer(name: "retryTimer" | "debounceTimer"): void {
    if (this[name] !== null) (this.options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this[name])
    this[name] = null
  }
}

function toPushOperation(op: SyncQueueItem): SyncPushInput["operations"][number] {
  return {
    opId: op.id,
    entity: op.entity,
    entityId: op.entityId,
    type: op.type,
    clientTime: op.clientTime,
    ...(op.patch ? { patch: op.patch } : {}),
    ...(op.fieldTimes ? { fieldTimes: op.fieldTimes } : {}),
  }
}

/**
 * 結果ごとの扱い。duplicate は reason（最初に処理したときの結果）で分ける（O4。設計書）:
 * applied → 消す、partial / conflict → 消して最新の行を取り直す、rejected → failed
 */
export function pushOutcome(result: SyncPushResult): "done" | "refetch" | "failed" | "retry" {
  switch (result.status) {
    case "applied":
    case "partial":
    case "conflict":
      return "done"
    case "rejected":
      return "failed"
    case "duplicate": {
      const reason = result.reason ?? ""
      if (reason === "applied") return "done"
      if (reason.startsWith("rejected")) return "failed"
      return "refetch"
    }
    default:
      return "retry"
  }
}
