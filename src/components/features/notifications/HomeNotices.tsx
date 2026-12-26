"use client"

import Link from "next/link"
import { useAccountDeletion } from "@/contexts/AccountDeletionContext"
import { noticeKey, useNotifications, type NoticeItem } from "@/contexts/NotificationsContext"
import { useToast } from "@/contexts/ToastContext"
import { pushCategoryOf } from "@/modules/notifications/domain/notificationKinds"
import { findGroupName } from "./messages"
import { NoticeRow } from "./NoticeRow"
import { PushGuide } from "./PushGuide"
import { useNoticeActors } from "./useNoticeActors"

/** ホームに出す件数。残りは一覧で見る */
const MAX_HOME_NOTICES = 3

interface ShownNoticesProps {
  notices: readonly NoticeItem[]
  groups: readonly { id: string; name: string }[]
  onOpen: (notice: NoticeItem) => void
  onClose: (notice: NoticeItem) => void
}

/** 出すお知らせがあるときだけ、メンバーの一覧を読む */
function ShownNotices({ notices, groups, onOpen, onClose }: ShownNoticesProps) {
  const actorsOf = useNoticeActors(notices)
  return (
    <ul className="space-y-2">
      {notices.map((notice) => (
        <NoticeRow
          key={noticeKey(notice)}
          notice={notice}
          groupName={findGroupName(groups, notice.groupId)}
          actors={actorsOf(notice)}
          isCompact
          onOpen={() => onOpen(notice)}
          onClose={() => onClose(notice)}
        />
      ))}
    </ul>
  )
}

/** ホームの一番上に、まだ見ていないお知らせを出す（#376）。なければ何も出さない */
export function HomeNotices({ groups }: { groups: readonly { id: string; name: string }[] }) {
  const notifications = useNotifications()
  const deletion = useAccountDeletion()
  const { showError } = useToast()
  if (!notifications?.notices) return null

  const { markRead } = notifications
  const waiting = notifications.notices.filter(({ isRead, isDone }) => !isRead && !isDone)
  // 退会の申し込みは、上の赤い知らせと二重に出さず、取り消した（申し込みがないと読めている）後も出さない。
  // 読み終える前も、出してすぐ消えることがないよう待つ。読めなくて分からないとき（undefined）は出す
  const isDeletionHidden =
    deletion !== null && (deletion.isBannerShown || deletion.isLoading || deletion.status === null)
  const candidates = waiting.filter(({ kind }) => !(kind === "deletion_requested" && isDeletionHidden))
  if (candidates.length === 0) return null

  // エージェントの操作で、参加の申し込みや安全のお知らせを押し出さない（それぞれの中は新しい順のまま）
  const isAgentWrite = ({ kind }: NoticeItem) => pushCategoryOf(kind) === "agent"
  const ordered = [...candidates.filter((notice) => !isAgentWrite(notice)), ...candidates.filter(isAgentWrite)]
  const shown = ordered.slice(0, MAX_HOME_NOTICES)
  const restCount = notifications.unreadCount - (waiting.length - candidates.length) - shown.length

  const handleClose = async (notice: NoticeItem) => {
    if (!(await markRead([notice]))) showError("お知らせを閉じられませんでした")
  }

  return (
    <section aria-label="お知らせ" className="mb-4" data-testid="home-notices">
      <ShownNotices
        notices={shown}
        groups={groups}
        onOpen={(notice) => void markRead([notice])}
        onClose={(notice) => void handleClose(notice)}
      />
      {restCount > 0 && (
        <Link
          href="/notifications"
          data-testid="home-notices-more"
          className="flex min-h-11 items-center justify-center text-sm font-semibold text-[var(--theme-bar)] underline"
        >
          ほか {restCount} 件を見る
        </Link>
      )}
      <PushGuide />
    </section>
  )
}
