"use client"

import { useCallback } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { db } from "@/lib/db"
import { trpc } from "@/infrastructure/trpc/client"
import { useDataSource } from "./useDataSource"
import { useCatalogSource } from "./useCatalogSource"
import { useOpenedGroups } from "./useOpenedGroups"
import { useSync } from "@/contexts/SyncContext"
import { sealGroupName } from "@/infrastructure/local/rowCipher"
import { GroupKeyWaitingError, isWaitingForKey } from "@/modules/e2ee/application/client/groupKeyring"
import { UNREADABLE_TEXT } from "@/modules/e2ee/domain/encryptedColumns"
import { E1_PREFIX } from "@/shared/schemas/e2ee"

/**
 * グループ一覧を取得するフック
 *
 * 重要: グループ一覧は「ログイン中」であれば常にサーバーのグループを出す
 * （グループ選択状態に関わらず）。サーバーに存在するグループのみを選択肢として表示するため
 *
 * - ログイン中で merge の前: tRPC の identity.getGroups
 * - ログイン中で merge 済み: ユーザー DB の所属グループのキャッシュ（同期の pull のたびに上書き。#62 O7）。
 *   refetch は同期（作成・参加などの後に呼ぶ）。初回の同期が終わるまでは読み込み中
 * - 未ログイン: グループなし
 */
export function useGroups() {
  const { isAuthLoading, user } = useDataSource()
  const { mode, store, awaitingFirstSync } = useCatalogSource()
  const { sync } = useSync()
  const utils = trpc.useUtils()

  // ログイン中かどうか
  const isLoggedIn = !!user
  const useCache = mode === "local"

  // 作成・参加などの後: 同期して所属グループのキャッシュを新しくし、identity.getGroups のキャッシュも無効にする
  // （グループの詳細・GroupContext は getGroups を読むので、古いままだと作ったグループが「見つかりません」になる。#62 O9）
  const refetchCache = useCallback(async () => {
    await sync()
    await utils.identity.getGroups.invalidate()
  }, [sync, utils])

  // ローカル（Dexie）クエリ - 未ログイン時はグループなし、merge 済みならユーザー DB のキャッシュ
  const localGroups = useLiveQuery(
    async () => {
      if (useCache) {
        if (!store) return undefined
        const rows = await store.db.groups.orderBy("createdAt").toArray()
        return rows.map((g) => ({
          id: g.id,
          name: g.name,
          inviteCode: g.inviteCode ?? null,
          inviteEnabled: g.inviteEnabled ?? false,
          // キャッシュは招待コードの期限を持たない（一覧の画面では使わない）
          inviteCodeExpiresAt: null,
          createdAt: g.createdAt,
          updatedAt: g.updatedAt,
          memberCount: g.memberCount ?? 0,
        }))
      }
      if (isLoggedIn) return undefined // ログイン中はサーバーを使用
      return [] // 未ログイン時はグループなし
    },
    [isLoggedIn, useCache, store]
  )

  // サーバー（tRPC）クエリ - ログイン中で、キャッシュを使わないとき
  const serverQuery = trpc.identity.getGroups.useQuery(undefined, {
    enabled: isLoggedIn && !isAuthLoading && !useCache,
  })
  const cachedGroups = useOpenedGroups(useCache ? localGroups : undefined)
  const serverGroups = useOpenedGroups(useCache ? undefined : serverQuery.data)

  if (useCache) {
    return {
      groups: cachedGroups ?? [],
      isLoading: cachedGroups === undefined || awaitingFirstSync || isAuthLoading,
      error: null,
      refetch: refetchCache,
    }
  }

  if (isLoggedIn) {
    return {
      groups: serverGroups ?? [],
      isLoading: serverQuery.isLoading || (serverQuery.data !== undefined && serverGroups === undefined) || isAuthLoading,
      error: serverQuery.error,
      refetch: serverQuery.refetch,
    }
  }

  return {
    groups: localGroups ?? [],
    isLoading: localGroups === undefined || isAuthLoading,
    error: null,
    refetch: async () => {},
  }
}

interface UseGroupOptions {
  groupId: string
}

/**
 * グループ詳細を取得するフック
 * メンバー一覧も取得
 */
export function useGroup(options: UseGroupOptions) {
  const { groupId } = options
  const { useServer, isAuthLoading } = useDataSource()
  const { mode, awaitingFirstSync } = useCatalogSource()
  const { sync, groupKeys, groupKeyring } = useSync()
  /**
   * グループの変更（tRPC。オンラインだけ）の後に、所属グループのキャッシュを新しくする（merge 済みのときだけ同期する。#62 O7）。
   * 待たない（画面の遷移を止めない）
   */
  const syncGroups = useCallback(() => {
    if (mode === "local") void sync()
  }, [mode, sync])

  // ローカル（Dexie）クエリ
  const localGroup = useLiveQuery(
    async () => {
      if (useServer) return undefined
      return db.groups.get(groupId)
    },
    [useServer, groupId]
  )

  const localMembers = useLiveQuery(
    async () => {
      if (useServer) return undefined
      return db.groupMembers.where("groupId").equals(groupId).toArray()
    },
    [useServer, groupId]
  )

  // サーバー（tRPC）クエリ - グループ一覧から該当グループを取得
  const groupsQuery = trpc.identity.getGroups.useQuery(undefined, {
    enabled: useServer && !isAuthLoading,
  })

  // メンバー一覧を取得
  const membersQuery = trpc.identity.getGroupMembers.useQuery(
    { groupId },
    {
      enabled: useServer && !isAuthLoading,
    }
  )
  const serverGroups = useOpenedGroups(groupsQuery.data)
  const isOpeningNames = groupsQuery.data !== undefined && serverGroups === undefined

  /** 送るグループの名前。暗号化したグループなら今の鍵で包み、鍵を使えなければ例外を投げる（平文を送らない。#300） */
  const storedName = groupsQuery.data?.find((g) => g.id === groupId)?.name
  const sealName = useCallback(
    async (name: string) => {
      // 端末の写しをまだ読み終えていない。平文のグループとは決めない
      if (groupKeys === null) throw new GroupKeyWaitingError()
      // 同期の直後に包み直すときは、描画を待たずに、受け取ったばかりの鍵を使う
      const view = groupKeyring?.getView() ?? groupKeys
      const isKnownPlain = view?.isPlain(groupId) ?? true
      // 端末がまだ切り替えを知らなくても、サーバーの名前が暗号文なら、平文で上書きしない
      if (name === UNREADABLE_TEXT || (isKnownPlain && storedName?.startsWith(E1_PREFIX))) throw new GroupKeyWaitingError()
      return sealGroupName(view, groupId, name)
    },
    [groupKeys, groupKeyring, groupId, storedName]
  )
  /** 切り替えの始まったグループか。8 文字のコードを使えず、メールと QR コードで招待する（#300） */
  const isEncrypted = (storedName?.startsWith(E1_PREFIX) || (groupKeys && !groupKeys.isPlain(groupId))) ?? false
  /** 切り替えの始まったグループかが、まだ分からない（端末の写しを読み終えていないか、一度も同期していない）。コードを出さない */
  const isCheckingEncryption =
    !isEncrypted && (groupKeys === null || (groupKeys !== undefined && awaitingFirstSync && !groupKeys.isKnown(groupId)))
  /** 暗号化したグループの鍵を、この端末で使えるか。自分の鍵が閉じている間と、平文のグループでは none */
  const keyStatus: "none" | "held" | "waiting" = !groupKeys || !isEncrypted
    ? "none"
    : isWaitingForKey(groupKeys, groupId)
      ? "waiting"
      : groupKeys.currentKey(groupId)
        ? "held"
        : "none"

  if (useServer) {
    const group = serverGroups?.find((g) => g.id === groupId) ?? null
    return {
      group,
      members: membersQuery.data ?? [],
      isLoading: groupsQuery.isLoading || isOpeningNames || membersQuery.isLoading || isAuthLoading,
      error: groupsQuery.error || membersQuery.error,
      refetch: async () => {
        syncGroups()
        await groupsQuery.refetch()
        await membersQuery.refetch()
      },
      syncGroups,
      /** 同期を終わるまで待つ（名前を今の鍵で包み直す前に、鍵を受け取る。#300） */
      syncNow: sync,
      sealName,
      isEncrypted,
      isCheckingEncryption,
      keyStatus,
    }
  }

  return {
    group: localGroup ?? null,
    members: localMembers ?? [],
    isLoading: localGroup === undefined || localMembers === undefined || isAuthLoading,
    error: null,
    refetch: async () => {},
    syncGroups,
    syncNow: sync,
    sealName,
    isEncrypted: false,
    isCheckingEncryption: false,
    keyStatus: "none" as const,
  }
}
