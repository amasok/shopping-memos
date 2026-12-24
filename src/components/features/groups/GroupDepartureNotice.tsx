"use client"

import { useQuery } from "@tanstack/react-query"
import { groupNoticeText } from "@/components/features/account/messages"
import { accountDeletionKey } from "@/contexts/AccountDeletionContext"
import { trpc } from "@/infrastructure/trpc/client"

/** メンバーの退会で、グループが消える日か、データを読めなくなりうる日の知らせ（#360）。なければ何も出さない */
export function GroupDepartureNotice({
  groupId,
  userId,
  disabled = false,
}: {
  groupId: string
  userId: string
  /** オフラインなど、サーバーに尋ねられないとき */
  disabled?: boolean
}) {
  const { client } = trpc.useUtils()
  const { data: notice } = useQuery({
    queryKey: accountDeletionKey(userId, "groupNotice", groupId),
    queryFn: () => client.accountDeletion.groupNotice.query({ groupId }),
    enabled: !disabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
  })
  if (!notice) return null
  return (
    <p
      role="status"
      className="rounded-xl border-2 border-red-600 bg-red-50 p-4 text-sm font-semibold leading-relaxed text-red-800"
      data-testid="group-departure-notice"
    >
      {groupNoticeText(notice.kind, notice.executeAfter)}
    </p>
  )
}
