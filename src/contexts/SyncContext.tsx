"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { useAuth } from "@/contexts/AuthContext"
import { useDataMerge } from "@/contexts/DataMergeContext"
import { useToast } from "@/contexts/ToastContext"
import { trpc } from "@/infrastructure/trpc/client"
import { SyncEngine, type SyncEngineState, type SyncTransport } from "@/infrastructure/sync/SyncEngine"
import { useE2eeApi } from "@/components/features/e2ee/useE2eeApi"
import type { LocalStore } from "@/infrastructure/local/repository"
import { onRestoreRequested, refreshResetCopy, restoreResetCopy, retirePersonalData } from "@/infrastructure/sync/resetCopy"
import { rewrapGroupKeys } from "@/infrastructure/sync/groupKeyResetCopy"
import { createGroupMigration } from "@/infrastructure/sync/groupMigration"
import { createGroupRotation } from "@/infrastructure/sync/groupRotation"
import { syncLockName } from "@/lib/db/syncLock"
import { getUserDb } from "@/lib/db/userDb"
import { setDbWaiting } from "@/lib/db/versionEvents"
import { SYNC_PROTOCOL_VERSION } from "@/shared/schemas/sync"
import { createE2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import { createGroupKeyring, type GroupKeyring, type GroupKeyView } from "@/modules/e2ee/application/client/groupKeyring"
import { registerStoredIdentity } from "@/modules/e2ee/application/client/identityRegistration"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { userGroupKeyStore } from "@/modules/e2ee/infrastructure/groupKeyStore"

/**
 * 同期の状態とエンジンを提供する（offline-support.md「SyncProvider」。#62 O6）
 *
 * ログイン中で、ゲストのデータの merge が終わったら、ユーザーの DB の同期エンジンを動かす。
 * 同期のきっかけ: 起動、online、前面に戻ったとき（前回から 30 秒以上空いたら）、手動、書き込みの後（requestSync）
 */

/** 前面に戻ったときに同期する、前回の同期からの間隔 */
export const RESUME_SYNC_INTERVAL_MS = 30_000

/** 競合でサーバーの値にしたときの知らせ（sync「競合の知らせ」。1 回の同期で 1 回） */
export const CONFLICT_TOAST_TEXT = "他の端末の変更を反映しました"

export interface SyncContextValue extends SyncEngineState {
  /** ログイン中の同期エンジン（ゲスト・merge の前は null） */
  engine: SyncEngine | null
  /** 端末の DB とキューに入れる個人の値を暗号化する鍵（LocalStore の sealingKey。engine があれば必ずある） */
  sealingKey: LocalStore["sealingKey"]
  /** 端末の DB の個人の値を解く鍵（LocalStore の openKey。engine があれば必ずある） */
  openKey: LocalStore["openKey"]
  /**
   * グループの鍵束の面（#300）。鍵や状態が替わると別のオブジェクトになる。端末の写しを読み終えるまでは null
   * （暗号化したグループを知らないまま平文で書かないよう、読み終えるまで端末の DB を使わせない）。ゲストなら undefined
   */
  groupKeys: GroupKeyView | null | undefined
  /** グループの作成・名前の変更・招待で、公開鍵の組と、待たずに今の鍵を読む（#300）。ゲストなら undefined */
  groupKeyring:
    | Pick<
        GroupKeyring,
        | "getView"
        | "openOwnIdentity"
        | "refresh"
        | "withCurrentKey"
        | "noteJoinRequest"
        | "hasJoinRequest"
        | "noteRekeyRequest"
        | "settleRekeyRequest"
        | "rekeyRequestedAt"
      >
    | undefined
  /** 自分が承認できる、グループへの申し込みの件数（グループの ID ごと。0 件のグループは入らない。#300） */
  requestCounts: ReadonlyMap<string, number>
  /** 手動で同期する（push → pull） */
  sync: () => Promise<void>
  /** ローカルへの書き込みの後に呼ぶ（2 秒のデバウンスで同期） */
  requestSync: () => void
  /** 送信できなかった変更を破棄する（#62 O9 の D8） */
  discardFailed: (opId: string) => Promise<void>
}

const IDLE_STATE: SyncEngineState = {
  isOnline: true,
  isSyncing: false,
  pendingCount: 0,
  failedCount: 0,
  lastSyncAt: null,
  sessionExpired: false,
  clientTooOld: false,
  stuck: false,
}

const noopSubscribe = () => () => {}
const idleSnapshot = () => IDLE_STATE
const noGroupKeys = () => undefined
const NO_REQUESTS: ReadonlyMap<string, number> = new Map()
const noRequests = () => NO_REQUESTS

const SyncContext = createContext<SyncContextValue | null>(null)

export function SyncProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const { isMergeCompleted } = useDataMerge()
  const utils = trpc.useUtils()
  const userId = user?.id ?? null
  // エンジンを作り直さないよう、知らせの関数は ref で渡す
  const { showToast } = useToast()
  const showToastRef = useRef(showToast)
  const utilsRef = useRef(utils)
  useEffect(() => {
    showToastRef.current = showToast
    utilsRef.current = utils
  }, [showToast, utils])

  const e2eeApi = useE2eeApi(userId)

  // エンジンの作成は副作用がない（DB を開くのも通信も start / sync から）。動かすのは effect で行う
  const running = useMemo(() => {
    if (!userId || !isMergeCompleted) return null
    const session = createE2eeSession({
      userId,
      api: e2eeApi,
      keys: deviceKeys,
      // エンジンの同期の中（ロックを取った後）で呼ばれるので、ロックを取らないほうを使う
      retire: (generation, key) => retirePersonalData(getUserDb(userId), userId, generation, key),
    })
    const groupKeyring = createGroupKeyring({
      userId,
      api: e2eeApi.groupKeys,
      keys: deviceKeys,
      store: userGroupKeyStore(userId),
    })
    const transport: SyncTransport = {
      // 別のタブで利用者が替わっていたら、サーバーが断る（この利用者の変更と鍵を、別の利用者に使わない）
      push: (input) => utils.client.sync.push.mutate({ ...input, expectedUserId: userId }),
      pull: (input) => utils.client.sync.pull.query({ ...input, expectedUserId: userId }),
      // 所属グループのキャッシュ（pull の後。#62 O7）
      getGroups: () => utils.client.identity.getGroups.query(),
    }
    const engine = new SyncEngine({
      db: getUserDb(userId),
      transport,
      e2ee: session,
      resetCopy: {
        restore: (key) =>
          restoreResetCopy(getUserDb(userId), userId, key, session.isMigrated(), {
            getKeySet: e2eeApi.getKeySet,
            getTags: () => utils.client.catalog.getTags.query({}),
            merge: (data) =>
              utils.client.sync.merge.mutate({
                protocolVersion: SYNC_PROTOCOL_VERSION,
                expectedUserId: userId,
                data,
              }),
          }),
        refresh: (key) => refreshResetCopy(getUserDb(userId), userId, key, e2eeApi),
        rewrapGroupKeys: (key) => rewrapGroupKeys(getUserDb(userId), userId, key, e2eeApi.groupKeys),
      },
      groupKeys: groupKeyring,
      groupWork: {
        rotate: createGroupRotation({ userId, api: e2eeApi.groupKeys, keyring: groupKeyring }),
        ...createGroupMigration({ userId, api: e2eeApi.groupKeys, keys: deviceKeys, keyring: groupKeyring }),
      },
      lockName: syncLockName(userId),
      onConflictBatch: () => showToastRef.current({ message: CONFLICT_TOAST_TEXT }),
    })
    return { engine, session, groupKeyring, userId }
  }, [userId, isMergeCompleted, utils.client, e2eeApi])
  const engine = running?.engine ?? null
  const groupKeyring = running?.groupKeyring
  /** 端末の写しを読み終えた鍵束 */
  const [loadedKeyring, setLoadedKeyring] = useState<GroupKeyring | null>(null)

  useEffect(() => {
    if (!running) return
    const { engine: instance, session, groupKeyring: keyring } = running
    // 状態を読んでいる間に止めたエンジンを、後から動かさない
    let disposed = false
    const loadGroupKeys = () => keyring.load().catch((error) => console.error("Group keys load failed:", error))
    /** 切り替え済みと知っているグループ（端末の写しを読み終えるまでは null） */
    let encrypted: string | null = null
    const encryptedGroups = () =>
      keyring.memberGroups().filter(({ state }) => state === "encrypted").map(({ groupId }) => groupId).sort().join()
    // グループが切り替わったら、前に読んだ平文の名前を使わない（切り替え済みのグループの平文は「（読めない値）」と出るため）
    const unsubscribeGroups = keyring.subscribe(() => {
      if (encrypted === null) return
      const before = encrypted
      encrypted = encryptedGroups()
      if (encrypted !== before) void utilsRef.current.identity.getGroups.invalidate()
    })
    void keyring.load().then(
      () => {
        encrypted ??= encryptedGroups()
        if (!disposed) setLoadedKeyring(keyring)
      },
      (error) => console.error("Group keys load failed:", error)
    )
    session
      .load()
      .then(async () => {
        if (disposed) return
        await instance.start()
        if (!disposed) await instance.sync()
      })
      .catch((error) => console.error("Sync start failed:", error))
    // パスキーで開けない端末にはアカウントの鍵を置いてあるので、公開鍵の登録がまだなら何も聞かずに登録する（#300）
    void registerStoredIdentity(e2eeApi, running.userId, deviceKeys)

    // 鍵が閉じている間に送れなかった変更と、取り直しが要る行があるので、開いたら（開き直したら）すぐに同期する
    let openedKey = session.currentKey()?.key
    const unsubscribeKey = keyVault.subscribe(() => {
      const key = session.currentKey()?.key
      // 開いたらグループの鍵を写しから解き、閉じたらメモリから捨てる（オフラインでも読めるように、同期を待たない）
      if (key !== openedKey) void loadGroupKeys()
      if (key && key !== openedKey) void instance.sync()
      openedKey = key
    })
    const unsubscribeRestore = onRestoreRequested(() => void instance.sync())

    const handleOnline = () => {
      instance.setOnline(true)
      void instance.sync()
    }
    const handleOffline = () => instance.setOnline(false)
    const handleVisibility = () => {
      if (document.visibilityState !== "visible") return
      const last = instance.getState().lastSyncAt
      if (!last || Date.now() - last.getTime() >= RESUME_SYNC_INTERVAL_MS) void instance.sync()
    }
    window.addEventListener("online", handleOnline)
    window.addEventListener("offline", handleOffline)
    document.addEventListener("visibilitychange", handleVisibility)
    return () => {
      disposed = true
      unsubscribeGroups()
      unsubscribeKey()
      unsubscribeRestore()
      window.removeEventListener("online", handleOnline)
      window.removeEventListener("offline", handleOffline)
      document.removeEventListener("visibilitychange", handleVisibility)
      void instance.stop()
    }
  }, [running, e2eeApi])

  const state = useSyncExternalStore(
    engine?.subscribe ?? noopSubscribe,
    engine?.getState ?? idleSnapshot,
    idleSnapshot
  )
  const groupKeyView = useSyncExternalStore(
    groupKeyring?.subscribe ?? noopSubscribe,
    groupKeyring?.getView ?? noGroupKeys,
    noGroupKeys
  )
  const requestCounts = useSyncExternalStore(
    groupKeyring?.subscribe ?? noopSubscribe,
    groupKeyring?.getRequestCounts ?? noRequests,
    noRequests
  )
  // 初回の同期を始められないと一覧を出せないので、端末の DB を開けないときと同じ案内を出す（#354）。
  // 同期済みの端末では一覧が見えるので出さない
  const isFirstSyncStuck = state.stuck && state.lastSyncAt === null
  useEffect(() => {
    if (!isFirstSyncStuck) return
    const key = {}
    setDbWaiting(key, true)
    return () => setDbWaiting(key, false)
  }, [isFirstSyncStuck])
  const sync = useCallback(async () => {
    await engine?.sync()
  }, [engine])
  const requestSync = useCallback(() => engine?.requestSync(), [engine])
  const discardFailed = useCallback(
    async (opId: string) => {
      await engine?.discardFailed(opId)
    },
    [engine]
  )

  return (
    <SyncContext.Provider
      value={{
        ...state,
        engine,
        sealingKey: running?.session.sealingKey,
        openKey: running?.session.currentKey,
        groupKeys: groupKeyring && loadedKeyring !== groupKeyring ? null : groupKeyView,
        groupKeyring,
        requestCounts,
        sync,
        requestSync,
        discardFailed,
      }}
    >
      {children}
    </SyncContext.Provider>
  )
}

export function useSync(): SyncContextValue {
  const context = useContext(SyncContext)
  if (!context) throw new Error("useSync must be used within a SyncProvider")
  return context
}
