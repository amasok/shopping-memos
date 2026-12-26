/** 移行しない利用者の個人のデータを、期限で消す日と、その前の知らせの規則（#299 の段階 6。design-dormant.md） */

export const DAY_MS = 24 * 60 * 60 * 1000
/** 1 回目の知らせから消すまで */
export const FIRST_NOTICE_DAYS = 30
/** 2 回目の知らせから消すまで */
export const LAST_NOTICE_DAYS = 7

export type DormantNoticeKind = "30d" | "7d"

export interface DormantUse {
  /** 最後に使った日時 */
  lastUsedAt: Date
  /** 消す対象の行のうち、最後に変わった日時 */
  rowsChangedAt: Date
  /** 知らせを送った日時 */
  notices: { readonly [K in DormantNoticeKind]?: Date }
}

export interface DormantSchedule {
  /** 最後に使ってから期限の日数が過ぎる日時（知らせの猶予は含まない） */
  deadline: Date
  /** 消してよい日時。今送る知らせがあれば、それを送った後の日時（メールに書く） */
  purgeAfter: Date
  /** 今送る知らせ */
  dueNotice: DormantNoticeKind | null
  /** 有効な知らせを送ってあるか */
  notified: Record<DormantNoticeKind, boolean>
  /** 知らせを 2 回とも送り、消してよい日時を過ぎた */
  canPurge: boolean
}

const addDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY_MS)
const latest = (...dates: Date[]) => new Date(Math.max(...dates.map((date) => date.getTime())))

export function dormantDeadline(lastUsedAt: Date, { days, startsAt }: { days: number; startsAt: Date }): Date {
  return addDays(latest(lastUsedAt, startsAt), days)
}

/**
 * 知らせは、最後に使った日時と、消す行の最後の変更より後に送ったものだけを数える。古い知らせの後に戻ってきた人や、
 * 知らせの後に個人の行になったデータ（グループの削除など）を、知らせ直さずに消さないため
 */
export function dormantSchedule(
  { lastUsedAt, rowsChangedAt, notices }: DormantUse,
  config: { days: number; startsAt: Date },
  now: Date
): DormantSchedule {
  const deadline = dormantDeadline(lastUsedAt, config)
  const first = notices["30d"] && notices["30d"] > latest(lastUsedAt, rowsChangedAt) ? notices["30d"] : null
  const last = first && notices["7d"] && notices["7d"] > first ? notices["7d"] : null
  const base = { deadline, notified: { "30d": first !== null, "7d": last !== null } }
  if (!first) {
    const isDue = now >= addDays(deadline, -FIRST_NOTICE_DAYS)
    const purgeAfter = latest(deadline, addDays(now, FIRST_NOTICE_DAYS))
    return { ...base, purgeAfter, dueNotice: isDue ? "30d" : null, canPurge: false }
  }
  const afterFirst = latest(deadline, addDays(first, FIRST_NOTICE_DAYS))
  if (!last) {
    const isDue = now >= addDays(afterFirst, -LAST_NOTICE_DAYS)
    const purgeAfter = latest(afterFirst, addDays(now, LAST_NOTICE_DAYS))
    return { ...base, purgeAfter, dueNotice: isDue ? "7d" : null, canPurge: false }
  }
  const purgeAfter = latest(afterFirst, addDays(last, LAST_NOTICE_DAYS))
  return { ...base, purgeAfter, dueNotice: null, canPurge: now >= purgeAfter }
}
