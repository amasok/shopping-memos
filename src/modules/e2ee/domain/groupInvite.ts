/** グループの招待の規則（#300。design-invite.md） */

/** メールの招待の期限 */
export const EMAIL_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** QR コードの期限 */
export const QR_INVITE_TTL_MS = 10 * 60 * 1000
/** 参加と渡し直しの申し込みの期限 */
export const JOIN_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** グループごとの、有効なメールの招待の上限 */
export const MAX_ACTIVE_INVITES = 20

const FALLBACK_NAME = "メンバー"
const DISPLAY_NAME_MAX = 20

/**
 * 招待のメールに入れる、招待した人の表示名。表示名は利用者が決められるので、なりすましの文面やリンクに使わせない。
 * NFKC でそろえ、制御・書式の文字と、名前を囲む「」を除く。リンクに見えるものは「メンバー」に替える
 */
export function inviterDisplayName(name: string | null | undefined): string {
  const cleaned = (name ?? "")
    .normalize("NFKC")
    // 書式の文字は消し（つなげて読まれる）、改行などの空きは 1 つの空白にそろえる
    .replace(/[\p{Cf}\p{Cs}\p{Co}\p{Cn}「」]/gu, "")
    .replace(/[\p{Cc}\p{Z}]+/gu, " ")
    .trim()
  // 「。」も、ドメインの区切りとしてリンクにされることがある
  if (cleaned === "" || /[.。]|:\/\//.test(cleaned)) return FALLBACK_NAME
  return Array.from(cleaned).slice(0, DISPLAY_NAME_MAX).join("").trim()
}
