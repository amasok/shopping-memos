/**
 * 画面での数量の表し方（#264）。数量は乗算記号（U+00D7）で「×2」と出す。
 */
export function formatQuantity(quantity: number): string {
  return `×${quantity}`
}

/** 数量が 2 以上なら「<名前> ×<数量>」、1 なら名前だけを返す */
export function withQuantity(name: string, quantity: number): string {
  return quantity > 1 ? `${name} ${formatQuantity(quantity)}` : name
}

/**
 * 日本時間の日時（#388）。期限などは、メール・お知らせ・画面のどこで見ても同じ日時になるよう、端末の時刻帯によらず日本時間で出す。
 * 購入履歴の日付だけは、端末の時刻のまま（src/app/history/page.tsx）
 */
function jstFormatter(options: Intl.DateTimeFormatOptions): (value: Date | string) => string {
  const format = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", ...options })
  return (value) => format.format(new Date(value))
}

/** 2026年12月9日 09:05 */
export const formatJstDateTime = jstFormatter({
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
})

/** 12月9日 9:05 */
export const formatJstMonthDayTime = jstFormatter({ month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })

/** 12月9日 */
export const formatJstMonthDay = jstFormatter({ month: "long", day: "numeric" })

/** 12/9 09:05 */
export const formatJstShortDateTime = jstFormatter({
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
})

/** 2026/12/09 */
export const formatJstDate = jstFormatter({ year: "numeric", month: "2-digit", day: "2-digit" })
