"use client"

import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { initializeDefaultTags } from "./tags"
import { ensureGuestDataMigrated } from "./guestData"
import { isDbBlocked, subscribeDbBlocked } from "./versionEvents"

interface DBContextValue {
  isReady: boolean
}

const DBContext = createContext<DBContextValue>({ isReady: false })

export function useDB() {
  return useContext(DBContext)
}

/** 端末の DB を開けずに待っている間の案内（#62 O6・#354。いつ出すかは versionEvents.ts） */
export function DbBlockedNotice() {
  const blocked = useSyncExternalStore(subscribeDbBlocked, isDbBlocked, () => false)
  if (!blocked) return null
  return (
    <div
      role="alert"
      data-testid="db-blocked-notice"
      className="fixed inset-x-0 top-[env(safe-area-inset-top)] z-50 bg-amber-100 px-4 py-3 text-center text-sm text-amber-900"
    >
      データを読み込めません。ほかのタブとホーム画面のアプリを全部閉じて、開き直してください。
    </div>
  )
}

export function DBProvider({ children }: { children: ReactNode }) {
  const [isReady, setIsReady] = useState(false)

  useEffect(() => {
    async function init() {
      try {
        // ゲストのデータの移行（以前の仕組みの端末では全テーブルを空にする）が終わってから準備完了にする（#183）。
        // Dexie の liveQuery は最初の読み込みの途中の書き込みを拾わないので、一覧の最初の読み込みが移行と重なると、
        // 空にした後も古いデータが画面に残る。一覧の hooks（useCatalogSource）は isReady まで読まない。
        // 移行に失敗しても続ける（移行は次の読み込みでやり直す）
        // ログイン中（merge 済み）の読み込みでも走る。以前の印がある端末では、ゲスト DB を空にするのが早まるだけ
        // （ログイン中の画面はゲスト DB を読まない）。印がない端末では、バージョンを付けるだけ
        await ensureGuestDataMigrated()
        await initializeDefaultTags()
        setIsReady(true)
      } catch (error) {
        console.error("Failed to initialize database:", error)
        setIsReady(true) // エラーでも続行
      }
    }
    init()
  }, [])

  return (
    <DBContext.Provider value={{ isReady }}>
      <DbBlockedNotice />
      {children}
    </DBContext.Provider>
  )
}
