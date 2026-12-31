"use client"

import { ChevronRight, X } from "lucide-react"
import Link from "next/link"
import { Fragment } from "react"
import type { NoticeItem } from "@/contexts/NotificationsContext"
import { cn } from "@/lib/utils"
import {
  formatNoticeDate,
  NOTICE_LIST_MESSAGES,
  noticeBreakdown,
  noticeDetail,
  noticeHref,
  noticeText,
  type NoticeActor,
  type NoticePart,
} from "./messages"

/** 名前を 1 つずつ囲み、名前の中の書式の文字で、隣の文の向きが変わらないようにする */
function Parts({ parts }: { parts: readonly NoticePart[] }) {
  return parts.map((part, i) => (typeof part === "string" ? part : <bdi key={i}>{part.name}</bdi>))
}

interface NoticeRowProps {
  notice: NoticeItem
  /** 端末が持つグループの名前。引けなければ null */
  groupName: string | null
  /** グループの商品を操作したエージェント。決められなければ null */
  actors: readonly NoticeActor[] | null
  /** まだ見ていない印を付ける */
  isMarked?: boolean
  /** 内訳を、何人分あっても全体で 2 行に切る。ホームが消した商品の名前で埋まらないようにし、全部は一覧で読む */
  isCompact?: boolean
  /** 開く先へ移るとき */
  onOpen?: () => void
  /** 渡すと「閉じる」を出す */
  onClose?: () => void
}

/** お知らせの 1 件（#376）。ホームと一覧で使う。対応が済んだものは薄くして、押せなくする */
export function NoticeRow({
  notice,
  groupName,
  actors,
  isMarked = false,
  isCompact = false,
  onOpen,
  onClose,
}: NoticeRowProps) {
  const { id, kind, groupId, itemCount, createdAt, isDone } = notice
  const text = noticeText(kind, { groupName, itemCount, actors })
  const breakdown = noticeBreakdown(kind, { groupName, itemCount, actors })
  // 済んだものに、これからすることの案内は出さない
  const detail = isDone ? null : noticeDetail(kind)
  const href = isDone ? null : noticeHref(kind, groupId)
  const textId = `notice-${id}`

  const content = (
    <>
      {isMarked && (
        <span className="mt-2 h-2 w-2 shrink-0 rounded-full bg-[var(--theme-bar)]" data-testid="notice-unread">
          <span className="sr-only">まだ見ていないお知らせ</span>
        </span>
      )}
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span id={textId} className={cn("block font-semibold", isDone ? "text-gray-500" : "text-gray-900")}>
          <Parts parts={text} />
        </span>
        {breakdown.length > 0 && (
          <span
            className={cn("block text-sm leading-relaxed text-gray-900", isCompact && "mt-1 line-clamp-2")}
            data-testid="notice-breakdowns"
          >
            {breakdown.map((line, i) => (
              <Fragment key={i}>
                {/* line-clamp は、中がブロックだと数え方がブラウザで違うので、改行で分ける */}
                {isCompact && i > 0 && <br />}
                <span className={isCompact ? undefined : "mt-1 block"} data-testid="notice-breakdown">
                  <Parts parts={line} />
                </span>
              </Fragment>
            ))}
          </span>
        )}
        {detail && <span className="mt-1 block text-sm leading-relaxed text-gray-600">{detail}</span>}
        <span className="mt-1 block text-xs text-gray-500">
          <time dateTime={createdAt.toISOString()}>{formatNoticeDate(createdAt)}</time>
          {isDone && <span className="ml-2">{NOTICE_LIST_MESSAGES.done}</span>}
        </span>
      </span>
      {href && !onClose && <ChevronRight className="h-5 w-5 shrink-0 self-center text-gray-400" aria-hidden="true" />}
    </>
  )
  const contentClass = "flex min-h-11 min-w-0 flex-1 items-start gap-3 rounded-xl p-4"

  return (
    <li
      className={cn("flex items-start rounded-xl", isDone ? "bg-gray-50" : "bg-card shadow-sm")}
      data-testid={`notice-${kind}`}
    >
      {href ? (
        <Link
          href={href}
          onClick={onOpen}
          className={cn(
            contentClass,
            "transition-colors hover:bg-gray-50 active:bg-gray-100",
            "focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-bar)]"
          )}
        >
          {content}
        </Link>
      ) : (
        <div className={contentClass}>{content}</div>
      )}
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label="閉じる"
          aria-describedby={textId}
          className={cn(
            "m-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-gray-500",
            "transition-colors hover:bg-gray-100 active:bg-gray-200",
            "focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-bar)]"
          )}
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
      )}
    </li>
  )
}
