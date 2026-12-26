"use client"

import { useEffect, useRef, useState } from "react"
import { Bell, LogIn } from "lucide-react"
import { NOTICE_LIST_MESSAGES as MESSAGES, findGroupName } from "@/components/features/notifications/messages"
import { NoticeRow } from "@/components/features/notifications/NoticeRow"
import { useNoticeActors } from "@/components/features/notifications/useNoticeActors"
import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { Button, EmptyState, LoadingPage, PageContainer } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { noticeKey, useNotifications } from "@/contexts/NotificationsContext"
import { useSync } from "@/contexts/SyncContext"
import { useGroups } from "@/hooks/data"

const icon = <Bell className="h-16 w-16" />

function LoginGuide() {
  const { login } = useAuth()
  return (
    <EmptyState
      icon={icon}
      title={MESSAGES.signedOut}
      action={
        <Button onClick={() => void login()}>
          <LogIn className="mr-2 h-5 w-5" />
          ログイン
        </Button>
      }
    />
  )
}

/** 一覧（#376）。出した分を見たことにし、まだ見ていなかった印は、この画面を離れるまで残す */
function NoticeList() {
  const notifications = useNotifications()
  const { sessionExpired } = useSync()
  const { groups } = useGroups()
  const notices = notifications?.notices
  const canAsk = notifications?.canAsk ?? false
  const checkedAt = notifications?.checkedAt ?? 0
  const markRead = notifications?.markRead
  const actorsOf = useNoticeActors(notices ?? [])

  // この画面を開いてから、まだ見ていない状態で出したもの
  const [marked, setMarked] = useState<ReadonlySet<string>>(new Set())
  const added = notices?.filter((notice) => !notice.isRead && !marked.has(noticeKey(notice))) ?? []
  if (added.length > 0) setMarked(new Set([...marked, ...added.map(noticeKey)]))

  // 読むたびに 1 回だけ送る（失敗したら、次に読んだときに送り直す）
  const sentFor = useRef(0)
  useEffect(() => {
    if (!notices || !markRead || !canAsk || sentFor.current === checkedAt) return
    sentFor.current = checkedAt
    void markRead(notices.filter(({ isRead }) => !isRead))
  }, [notices, markRead, canAsk, checkedAt])

  if (!notifications) return <LoadingPage />
  if (!notices) {
    if (sessionExpired) return <LoginGuide />
    if (!canAsk) return <EmptyState icon={icon} title={MESSAGES.offline} />
    if (!notifications.isFailed) return <LoadingPage />
    return (
      <EmptyState
        icon={icon}
        title={MESSAGES.failed}
        action={<Button onClick={() => void notifications.refetch()}>もう一度読み込む</Button>}
      />
    )
  }
  if (notices.length === 0) {
    return <EmptyState icon={icon} title={MESSAGES.empty} description={MESSAGES.emptyDetail} />
  }
  return (
    <ul className="space-y-2" data-testid="notice-list">
      {notices.map((notice) => (
        <NoticeRow
          key={notice.id}
          notice={notice}
          groupName={findGroupName(groups, notice.groupId)}
          actors={actorsOf(notice)}
          isMarked={!notice.isDone && marked.has(noticeKey(notice))}
        />
      ))}
    </ul>
  )
}

export default function NotificationsPage() {
  const { user, isLoading } = useAuth()
  return (
    <AppLayout showBottomNav={false}>
      <Header title="お知らせ" showBackButton backHref="/" />
      <PageContainer data-testid="notifications-page">
        {isLoading ? <LoadingPage /> : user ? <NoticeList key={user.id} /> : <LoginGuide />}
      </PageContainer>
    </AppLayout>
  )
}
