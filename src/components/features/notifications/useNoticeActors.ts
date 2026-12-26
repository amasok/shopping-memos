"use client"

import { useQuery } from "@tanstack/react-query"
import { useAuth } from "@/contexts/AuthContext"
import { noticeMembersKey, useNotifications, type NoticeItem } from "@/contexts/NotificationsContext"
import { trpc } from "@/infrastructure/trpc/client"
import type { NoticeActor, NoticePart } from "./messages"

/** グループの ID → 人の ID → 名前。読めなかったグループは入らない */
type MemberNames = ReadonlyMap<string, ReadonlyMap<string, string>>

function agentLabel(name: string | undefined, isMe: boolean): NoticePart[] {
  if (isMe) return ["あなたのエージェント"]
  if (name === undefined) return ["前のメンバーのエージェント"]
  return name ? [{ name }, "さんのエージェント"] : ["名前のないメンバーのエージェント"]
}

/**
 * グループの商品を操作したエージェントの持ち主を、今のメンバーの一覧で引く（#428）。
 * 返す関数は、だれかを決められないとき（読み込み中・失敗・自分が抜けた）と、内訳のないお知らせでは null
 */
export function useNoticeActors(notices: readonly NoticeItem[]): (notice: NoticeItem) => NoticeActor[] | null {
  const userId = useAuth().user?.id ?? null
  const { canAsk = false, checkedAt = 0 } = useNotifications() ?? {}
  const { client } = trpc.useUtils()
  const groupIds = [...new Set(notices.flatMap(({ groupId, activities }) => (groupId && activities ? [groupId] : [])))].sort()

  const { data, isPlaceholderData } = useQuery({
    // お知らせを読むたびに取り直す。その後に入った人の操作を「前のメンバー」と出さないため
    queryKey: noticeMembersKey(userId, checkedAt, groupIds),
    queryFn: async (): Promise<MemberNames> => {
      const entries = await Promise.all(
        groupIds.map(async (groupId) => {
          try {
            const members = await client.identity.getGroupMembers.query({ groupId })
            return [[groupId, new Map(members.map((member) => [member.userId, member.user.name ?? ""]))] as const]
          } catch {
            // 抜けたグループは断られる。1 つの失敗で、ほかのグループを止めない
            return []
          }
        })
      )
      return new Map(entries.flat())
    },
    enabled: canAsk && userId !== null && groupIds.length > 0,
    staleTime: Infinity,
    // 取り直す間は、前の一覧で出す。別の利用者の一覧は使わない
    placeholderData: (previous, query) => (query?.queryKey[1] === userId ? previous : undefined),
  })

  return ({ groupId, activities }) => {
    const names = groupId === null ? undefined : data?.get(groupId)
    if (!names || !activities) return null
    // 前の一覧にいない人は、後から入ったのかもしれないので、まだ決めない
    if (isPlaceholderData && activities.some((activity) => !names.has(activity.userId))) return null
    return activities.map((activity) => ({
      label: agentLabel(names.get(activity.userId), activity.userId === userId),
      itemCount: activity.itemCount,
      deletedNames: activity.deletedNames,
    }))
  }
}
