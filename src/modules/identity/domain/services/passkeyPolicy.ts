/**
 * パスキーの件数と登録の回数の上限（#61 A5。change 61-a5-passkey の design の D4）
 *
 * 登録の回数は otp_events の passkey_registered（直近 24 時間）をユーザー（email_hash）と IP で数える。
 * 呼ぶ側（OtpEventRepository.guardPasskeyRegistration）は advisory lock の中で「数える → 判定 → 受け付けるなら記録する」の順に行う。
 * 削除は回数で止めない（乗っ取った人が枠を使い切り、本人が犯人のパスキーを消せなくなるのを防ぐ）
 */

export const PASSKEY_POLICY = {
  /** 1 人が持てるパスキーの数 */
  maxPasskeysPerUser: 10,
  /** 1 人の登録の確認の回数（windowMs あたり） */
  registrationsPerUserPerWindow: 5,
  /** 1 つの IP からの登録の確認の回数（windowMs あたり） */
  registrationsPerIpPerWindow: 10,
  windowMs: 24 * 60 * 60 * 1000,
} as const

export type PasskeyRegistrationDecision = { kind: "allow" } | { kind: "reject"; reason: "user-limit" | "ip-limit" }

/** 持っている件数が上限に達しているか */
export function hasReachedPasskeyLimit(passkeyCount: number): boolean {
  return passkeyCount >= PASSKEY_POLICY.maxPasskeysPerUser
}

/** 登録した後の件数が上限を超えたか（同時の登録の数え直し。#250） */
export function exceedsPasskeyLimit(passkeyCount: number): boolean {
  return passkeyCount > PASSKEY_POLICY.maxPasskeysPerUser
}

/** 直近 24 時間の登録の回数（ユーザー・IP）から、もう 1 回受け付けるかを決める */
export function decidePasskeyRegistration(counts: { userCount: number; ipCount: number }): PasskeyRegistrationDecision {
  if (counts.userCount >= PASSKEY_POLICY.registrationsPerUserPerWindow) return { kind: "reject", reason: "user-limit" }
  if (counts.ipCount >= PASSKEY_POLICY.registrationsPerIpPerWindow) return { kind: "reject", reason: "ip-limit" }
  return { kind: "allow" }
}
