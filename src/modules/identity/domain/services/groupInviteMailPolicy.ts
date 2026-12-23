/**
 * グループの招待のメールの回数の上限（#300。design-invite.md の「回数の上限」）。
 * 送信サービスの 1 日の上限はログインのコードと共用なので、アカウントや IP を増やしても使い切れないようにする
 */
export const GROUP_INVITE_MAIL_POLICY = {
  /** 数える期間（直近 24 時間） */
  windowMs: 24 * 60 * 60 * 1000,
  /** アプリ全体 */
  total: 30,
  perSender: 10,
  perIp: 20,
  perRecipient: 3,
} as const

/** 直近 24 時間の数。total・recipient は送った数、sender・ip は送ろうとした数 */
export interface GroupInviteMailCounts {
  total: number
  sender: number
  ip: number
  recipient: number
}

export type GroupInviteMailDecision =
  | "send"
  /** 宛先の上限。送ったときと区別できない応答を返す */
  | "silent"
  /** 全体・送る人・IP の上限。今は送れないと伝える */
  | "unavailable"

/** 全体の上限を先に見る。宛先の上限は、ほかの上限に当たっていないときだけ見る */
export function decideGroupInviteMail(counts: GroupInviteMailCounts): GroupInviteMailDecision {
  const { total, perSender, perIp, perRecipient } = GROUP_INVITE_MAIL_POLICY
  if (counts.total >= total || counts.sender >= perSender || counts.ip >= perIp) return "unavailable"
  return counts.recipient >= perRecipient ? "silent" : "send"
}
