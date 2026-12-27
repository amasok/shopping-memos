import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"

export interface OtpIdentifiers {
  /** 平文の識別子を、auth_verifications.identifier に入れる値にする（#306 の D3） */
  hash: (identifier: string) => string
  /** ログインのコードの行（"sign-in-otp-" は Better Auth の emailOTP の形） */
  signIn: (email: string) => string
  /** アドレスを変えるコードの行（#462）。ログインのコードとは前置きが違うので、互いに相手のコードを引けない */
  emailChange: (userId: string) => string
}

/** auth_verifications.identifier の値を作る。secret は OTP_EVENT_HMAC_KEY */
export function createOtpIdentifiers(secret: string): OtpIdentifiers {
  const hash = createKeyedHasher(secret, "authVerificationIdentifier")
  return {
    hash,
    signIn: (email) => hash(`sign-in-otp-${email}`),
    emailChange: (userId) => hash(`change-email-otp-${userId}`),
  }
}
