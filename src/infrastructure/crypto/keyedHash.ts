import { createHmac, hkdfSync } from "node:crypto"

/**
 * 用途ごとの鍵付きハッシュ（#306 の design D3）
 *
 * 認証の記録のメールアドレスと IP を、平文を残さずに等号で照合・集計するための値。
 * `base64url(HMAC-SHA256(導いた鍵, 元の値))`（43 文字）で、鍵は OTP_EVENT_HMAC_KEY から HKDF-SHA256 で用途ごとに導く。
 *
 * - 用途で鍵を分けるのは、表どうしで値を突き合わせて「同じ人・同じ IP」と分かるのを防ぐため
 * - ラベルは一度使ったら変えない（変えると、前に書いた値と合わなくなる）
 */

export const KEYED_HASH_LABELS = {
  /** otp_events.ip_hash */
  otpEventsIp: "shopping-memos:otp-events-ip",
  /** auth_verifications.identifier */
  authVerificationIdentifier: "shopping-memos:auth-verification-identifier",
  /** rate_limits.key */
  rateLimitKey: "shopping-memos:rate-limit-key",
  /** push_subscriptions.endpoint_hash（プッシュ通知の送り先の URL。#376） */
  pushEndpoint: "shopping-memos:push-endpoint",
  /** アドレスを変えるコードの、宛先ごとの回数の上限のキー（#462） */
  emailChangeRecipient: "shopping-memos:email-change-recipient",
} as const

export type KeyedHashPurpose = keyof typeof KEYED_HASH_LABELS

const KEY_BYTES = 32

/** secret から用途の鍵を導き、値をハッシュにする関数を返す（鍵を導くのは作るときの 1 回だけ） */
export function createKeyedHasher(secret: string, purpose: KeyedHashPurpose): (value: string) => string {
  if (!secret) throw new Error("鍵付きハッシュの元の鍵がありません")
  const key = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), KEYED_HASH_LABELS[purpose], KEY_BYTES))
  return (value) => createHmac("sha256", key).update(value).digest("base64url")
}
