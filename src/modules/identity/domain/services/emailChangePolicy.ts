/** ログイン用のメールアドレスを変えるコードの決まり（#462 の design D2） */

export const EMAIL_CHANGE_POLICY = {
  /** コードの期限 */
  expiresInMs: 5 * 60 * 1000,
  /** 1 つのコードを試せる回数 */
  maxAttempts: 3,
  /** 次のコードを作れるまでの間 */
  resendIntervalMs: 60 * 1000,
} as const

export interface IssuedEmailChangeCode {
  /** コードを頼んだセッション。ほかのセッションでは使えない */
  sessionId: string
  /** 試した回数 */
  attempts: number
  expiresAt: Date
}

/** 新しいコードを作ってよいか。前のコードの時刻が now より後（時計のずれ）でも、まだ待たせる */
export function canIssueCode(lastIssuedAt: Date | null, now: Date): boolean {
  return lastIssuedAt === null || now.getTime() - lastIssuedAt.getTime() >= EMAIL_CHANGE_POLICY.resendIntervalMs
}

/** このセッションで、コードを照合してよいか */
export function isCodeUsable(code: IssuedEmailChangeCode, sessionId: string, now: Date): boolean {
  return (
    code.sessionId === sessionId &&
    code.attempts < EMAIL_CHANGE_POLICY.maxAttempts &&
    code.expiresAt.getTime() > now.getTime()
  )
}
