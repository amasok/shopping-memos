"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { hasNoticeMessage } from "@/components/features/notifications/messages"
import { useDeletedNames } from "@/components/features/notifications/useDeletedNames"
import { useAuth } from "@/contexts/AuthContext"
import { useSync } from "@/contexts/SyncContext"
import { useConnectivity } from "@/hooks/useConnectivity"
import { trpc } from "@/infrastructure/trpc/client"
import { serverErrorCode } from "@/lib/trpcError"
import type { NotificationKind } from "@/modules/notifications/domain/notificationKinds"
import { SESSION_USER_CHANGED } from "@/shared/schemas/e2ee"

/** 画面に戻ったときに読み直す、前回からの間隔 */
const LIST_STALE_MS = 30_000

const QUERY_SCOPE = "notifications"

/** お知らせに出す人の名前を引く、グループのメンバーの一覧のキー（useNoticeActors）。利用者が替わると、お知らせと一緒に消える */
export const noticeMembersKey = (userId: string | null, checkedAt: number, groupIds: readonly string[]) =>
  [QUERY_SCOPE, userId, "members", checkedAt, groupIds] as const

const isUserChanged = (error: unknown) => serverErrorCode(error) === SESSION_USER_CHANGED

export interface NoticeItem {
  id: string
  kind: NotificationKind
  groupId: string | null
  /** 外部のエージェントの操作の件数。なければ、数のない文を出す */
  itemCount: number | null
  /** グループの商品への操作の、人ごとの内訳。ほかの種類と、内訳のない行では null */
  activities: { userId: string; itemCount: number; deletedNames: string[] }[] | null
  createdAt: Date
  isRead: boolean
  /** 対応が要る種類で、もう対応が済んでいる */
  isDone: boolean
}

type SeenNotice = Pick<NoticeItem, "id" | "createdAt">

/** 同じ行でも、日時が新しくなったら別の出来事として扱う（サーバーの markRead と同じ見分け方） */
export const noticeKey = ({ id, createdAt }: SeenNotice) => `${id}:${createdAt.getTime()}`

interface NotificationsValue {
  /** 新しい順。まだ読めていなければ undefined */
  notices: NoticeItem[] | undefined
  /** まだ見ていない件数。対応が済んだものは入れない */
  unreadCount: number
  /** 最後に読んだ時刻 */
  checkedAt: number
  /** 今サーバーに尋ねられるか（オフライン・セッション切れでは false） */
  canAsk: boolean
  /** 一度も読めないまま、読み込みに失敗した */
  isFailed: boolean
  refetch: () => Promise<unknown>
  /** 見たことにする。画面にはすぐ映し、失敗したら戻して false を返す */
  markRead: (seen: readonly SeenNotice[]) => Promise<boolean>
}

const NotificationsContext = createContext<NotificationsValue | null>(null)

const NOTHING_SEEN: ReadonlySet<string> = new Set()

/**
 * 自分のお知らせ（#376）。ホーム・ベル・一覧が同じものを見るので、ここで 1 つだけ持つ。
 * 取り直すのは、起動・画面に戻ったとき・プッシュの合図が来たとき（PushContext）だけ。端末の DB には置かない
 */
export function NotificationsProvider({ children }: { children: ReactNode }) {
  const { user, status, refresh } = useAuth()
  const { sessionExpired } = useSync()
  const { isOffline } = useConnectivity()
  const { client } = trpc.useUtils()
  const queryClient = useQueryClient()
  const userId = user?.id ?? null
  const canAsk = userId !== null && status === "authenticated" && !isOffline && !sessionExpired

  const { data, dataUpdatedAt, isLoadingError, refetch } = useQuery({
    queryKey: [QUERY_SCOPE, userId],
    queryFn: async () => {
      try {
        return await client.notifications.list.query({ expectedUserId: userId ?? undefined })
      } catch (error) {
        // 別のタブで利用者が替わっていた。画面のほうを今の利用者に合わせる
        if (isUserChanged(error)) void refresh()
        throw error
      }
    },
    enabled: canAsk,
    staleTime: LIST_STALE_MS,
    refetchOnWindowFocus: true,
    refetchOnReconnect: false,
  })

  const deletedNames = useDeletedNames(data?.notices)

  // 読み込み直さずに利用者が替わっても、前の人のお知らせをメモリに残さない
  useEffect(() => {
    queryClient.removeQueries({ queryKey: [QUERY_SCOPE], predicate: ({ queryKey }) => queryKey[1] !== userId })
  }, [queryClient, userId])

  // この画面で見たもの。読み直しの途中の古い答えで、見ていない状態に戻らないよう、サーバーの答えとは別に持つ
  const [seen, setSeen] = useState({ userId, keys: NOTHING_SEEN })
  if (seen.userId !== userId) setSeen({ userId, keys: NOTHING_SEEN })
  const seenKeys = seen.userId === userId ? seen.keys : NOTHING_SEEN

  const markRead = useCallback(
    async (targets: readonly SeenNotice[]) => {
      if (userId === null || targets.length === 0) return true
      const keys = targets.map(noticeKey)
      const update = (change: (keys: Set<string>) => void) =>
        setSeen((current) => {
          // 送っている間に利用者が替わった
          if (current.userId !== userId) return current
          const next = new Set(current.keys)
          change(next)
          return { userId, keys: next }
        })
      update((next) => keys.forEach((key) => next.add(key)))
      try {
        await client.notifications.markRead.mutate({
          notices: targets.map(({ id, createdAt }) => ({ id, createdAt })),
          expectedUserId: userId,
        })
        return true
      } catch (error) {
        update((next) => keys.forEach((key) => next.delete(key)))
        // 別のタブで利用者が替わっていた。画面のほうを今の利用者に合わせる
        if (isUserChanged(error)) void refresh()
        return false
      }
    },
    [userId, client, refresh]
  )

  const value = useMemo<NotificationsValue | null>(() => {
    if (userId === null) return null
    // サーバーの件数から、ここで見たものと、この版では文を出せない種類を引く
    const uncounted =
      data?.notices.filter(
        (notice) =>
          !notice.readAt && !notice.isDone && (seenKeys.has(noticeKey(notice)) || !hasNoticeMessage(notice.kind))
      ).length ?? 0
    return {
      notices: data?.notices
        .filter(({ kind }) => hasNoticeMessage(kind))
        .map((notice) => ({
          id: notice.id,
          kind: notice.kind,
          groupId: notice.groupId,
          itemCount: notice.itemCount,
          // 前の版のサーバーの応答には、ない
          activities:
            notice.activities?.map(({ userId, itemCount, deleted }) => ({
              userId,
              itemCount,
              deletedNames: deleted.flatMap(({ value }) => deletedNames.get(value) ?? []),
            })) ?? null,
          createdAt: notice.createdAt,
          isRead: notice.readAt !== null || seenKeys.has(noticeKey(notice)),
          isDone: notice.isDone,
        })),
      unreadCount: Math.max(0, (data?.unreadCount ?? 0) - uncounted),
      checkedAt: dataUpdatedAt,
      canAsk,
      isFailed: isLoadingError,
      refetch,
      markRead,
    }
  }, [userId, data, deletedNames, seenKeys, dataUpdatedAt, canAsk, isLoadingError, refetch, markRead])

  return <NotificationsContext.Provider value={value}>{children}</NotificationsContext.Provider>
}

/** ログインしていないときと、Provider の外（ヘッダーだけの単体のテストなど）では null */
export function useNotifications(): NotificationsValue | null {
  return useContext(NotificationsContext)
}
