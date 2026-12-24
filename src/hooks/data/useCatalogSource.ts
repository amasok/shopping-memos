"use client"

import { useCallback, useMemo } from "react"
import { useAuth } from "@/contexts/AuthContext"
import { useGroup } from "@/contexts/GroupContext"
import { useDataMerge } from "@/contexts/DataMergeContext"
import { useSync } from "@/contexts/SyncContext"
import { createClock } from "@/infrastructure/local/clock"
import type { LocalStore } from "@/infrastructure/local/repository"
import { db as guestDb } from "@/lib/db"
import { getUserDb } from "@/lib/db/userDb"
import { useDB } from "@/lib/db/provider"

/**
 * カタログの読み書きの経路（openspec の catalog「ログインの状態によるカタログの読み書きの経路」）
 *
 * - guest: ログインしていない、またはログイン中で merge が終わる前。ゲスト DB（キューに積まない）
 * - local: ログイン中・merge 済み。ユーザー DB（キューに積み、書き込みの後に同期を予約する）
 */
export type CatalogMode = "guest" | "local"

export function resolveCatalogMode(state: { isLoggedIn: boolean; isMergeCompleted: boolean }): CatalogMode {
  if (!state.isLoggedIn || !state.isMergeCompleted) return "guest"
  return "local"
}

/** ゲストの時計は補正なしの端末の時計（サーバーと同期しない） */
const guestClock = createClock(0)
const guestStore: LocalStore = { db: guestDb, clock: guestClock, queue: false }

export interface CatalogSource {
  mode: CatalogMode
  /**
   * 端末の DB に読み書きするときの store（local で同期エンジンがまだないか、グループの鍵の状態を読み終えていないとき、
   * guest でゲストの DB の準備（移行と初期タグ）が終わる前は null）
   */
  store: LocalStore | null
  /** local で、ユーザー DB の初回の同期が一度も終わっていない（一覧は読み込み中にする） */
  awaitingFirstSync: boolean
  /** ログイン中で、取り込み（merge）が終わっていない。ゲストの DB を読むので、行がなくても、ないとは言えない */
  awaitingMerge: boolean
  /** 選んでいるグループ */
  selectedGroupId: string | undefined
  isAuthLoading: boolean
  /** 端末の DB に書いた後に呼ぶ（local なら 2 秒のデバウンスで同期を予約する） */
  afterWrite: () => void
}

export function useCatalogSource(): CatalogSource {
  const { user, isLoading: isAuthLoading } = useAuth()
  const { selectedGroupId } = useGroup()
  const { isMergeCompleted } = useDataMerge()
  const { engine, sealingKey, openKey, groupKeys, requestSync, lastSyncAt } = useSync()
  // ゲストの DB の準備（移行と初期タグの作成。DBProvider）が終わるまで、ゲストの DB を読み書きしない（#183）。
  // Dexie の liveQuery は最初の読み込みの途中の書き込みを拾わないので、移行と重なると古いデータが画面に残る
  const { isReady: guestDbReady } = useDB()

  const mode = resolveCatalogMode({ isLoggedIn: !!user, isMergeCompleted })
  const userId = user?.id

  const store = useMemo<LocalStore | null>(() => {
    if (mode === "guest") return guestDbReady ? guestStore : null
    // グループの鍵の状態を読み終える前（null）は使わない（暗号化したグループに平文で書かないため。#300）。
    // 鍵や状態が替わると groupKeys も替わるので、store を作り直して読み直させる
    if (mode === "local" && engine && userId && groupKeys !== null) {
      return {
        db: getUserDb(userId),
        clock: engine.getClock(),
        queue: true,
        sealingKey,
        openKey,
        ...(groupKeys ? { groupKeys: () => groupKeys } : {}),
      }
    }
    return null
  }, [mode, engine, sealingKey, openKey, groupKeys, userId, guestDbReady])

  const afterWrite = useCallback(() => {
    if (mode === "local") requestSync()
  }, [mode, requestSync])

  return {
    mode,
    store,
    awaitingFirstSync: mode === "local" && lastSyncAt === null,
    awaitingMerge: !!user && !isMergeCompleted,
    selectedGroupId,
    isAuthLoading,
    afterWrite,
  }
}

/** local で同期エンジンがまだないときの書き込みのエラー（design.md D1） */
export function requireStore(source: CatalogSource): LocalStore {
  if (!source.store) throw new Error("準備中です。少し待ってからもう一度お試しください")
  return source.store
}
