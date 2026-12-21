"use client"

import { useAuth } from "@/contexts/AuthContext"
import { useGroup } from "@/contexts/GroupContext"
import { useDataMerge } from "@/contexts/DataMergeContext"
import { useEffect } from "react"

// 開発環境でのログ出力
const isDev = process.env.NODE_ENV !== "production"

/**
 * データソースを判定するフック
 *
 * - ログイン中かつマージ完了（useServer）: ユーザー DB と同期（useCatalogSource の "local"）。
 *   グループの変更とメンバーの一覧は tRPC の identity を使う
 * - ログイン中だがマージ未完了: ゲスト DB を使用（マージ中）
 * - 未ログイン: ゲスト DB を使用
 *
 * カタログ・買い物の読み書きの経路は useCatalogSource が決める（#62 O11）
 */
export function useDataSource() {
  const { user, isLoading } = useAuth()
  const { selectedGroupId } = useGroup()
  const { isMergeCompleted } = useDataMerge()

  const isLoggedIn = !!user

  // ログイン中かつマージ完了の場合のみサーバーを使用
  const useServer = isLoggedIn && isMergeCompleted

  // デバッグログ
  useEffect(() => {
    if (isDev) {
      console.log("[useDataSource]", {
        isLoggedIn,
        isMergeCompleted,
        useServer,
        selectedGroupId,
        userId: user?.id,
      })
    }
  }, [isLoggedIn, isMergeCompleted, useServer, selectedGroupId, user?.id])

  return {
    /** ログイン中かつマージ完了か（ユーザー DB と同期を使う） */
    useServer,
    /** ゲスト DB を使うか */
    useLocal: !useServer,
    /** 認証状態の読み込み中か */
    isAuthLoading: isLoading,
    /** ログイン中のユーザー */
    user,
    /** 現在選択中のグループID */
    selectedGroupId,
    /** データマージが完了しているか */
    isMergeCompleted,
  }
}
