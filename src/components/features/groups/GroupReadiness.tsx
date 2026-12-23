"use client"

import { useQuery } from "@tanstack/react-query"
import { useE2eeApi } from "@/components/features/e2ee/useE2eeApi"

/**
 * 平文のグループの切り替えを待っている間、準備がまだの人の名前を出す（#300。design-migration.md の「始める条件」）。
 * 暗号化を始められないグループ（スイッチが off）と、全員の準備がそろったグループには何も出さない
 */
export function GroupReadiness({
  groupId,
  userId,
  members,
  disabled = false,
}: {
  groupId: string
  userId: string
  members: readonly { userId: string; name: string }[]
  /** オフラインなど、サーバーに尋ねられないとき */
  disabled?: boolean
}) {
  const api = useE2eeApi(userId)
  const { data: notReady } = useQuery({
    queryKey: ["groupKeys", "notReady", userId, groupId],
    queryFn: async () => {
      const { state, startAllowed, members: all } = await api.groupKeys.getState({ groupId })
      return state === "plain" && startAllowed ? all.filter(({ ready }) => !ready).map((member) => member.userId) : []
    },
    enabled: !disabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
  })
  const names = members
    .filter((member) => notReady?.includes(member.userId))
    .map(({ userId: id, name }) => (id === userId ? `${name}（あなた）` : name))
  if (names.length === 0) return null
  return (
    <p className="break-words rounded-xl bg-white p-4 text-sm leading-relaxed text-gray-700 shadow-sm" data-testid="group-readiness">
      まだ準備ができていない人: {names.join("、")}。全員がアプリを開くと、このグループのデータが暗号化されます
    </p>
  )
}
