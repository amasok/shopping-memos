// @vitest-environment node
import { describe, expect, it, vi } from "vitest"

vi.mock("../notifyUserById", () => ({ notifyByEmail: vi.fn(), sendCodeByEmail: vi.fn() }))

import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"
import { createEmailChangeCodeHasher } from "../emailChangeMail"
import { createOtpIdentifiers } from "../otpIdentifier"
import { createOtpHasher } from "../server"

/** アドレスを変えるコードの、DB に置く値（#462 の design D2） */
const SECRET = "test-secret-0123456789-0123456789-abcdef"
const input = { userId: "user-1", newEmail: "new@example.com", code: "123456" }

describe("コードの HMAC", () => {
  const hash = createEmailChangeCodeHasher(SECRET)

  it("同じ値なら同じで、利用者・アドレス・コード・鍵のどれが違っても変わる", () => {
    expect(createEmailChangeCodeHasher(SECRET)(input)).toBe(hash(input))
    const others = [
      hash({ ...input, userId: "user-2" }),
      hash({ ...input, newEmail: "other@example.com" }),
      hash({ ...input, code: "123457" }),
      createEmailChangeCodeHasher(`${SECRET}x`)(input),
    ]
    expect(new Set([hash(input), ...others]).size).toBe(5)
  })

  it("つなぎ目をずらした値とは同じにならない", () => {
    expect(hash({ userId: "a", newEmail: "bc", code: "1" })).not.toBe(hash({ userId: "ab", newEmail: "c", code: "1" }))
  })

  it("ログインのコードのハッシュとは違い、元の値を含まない", async () => {
    expect(hash(input)).not.toBe(await createOtpHasher(SECRET)(input.code))
    expect(hash(input)).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })
})

describe("コードの行の識別子", () => {
  it("ログインと変更で違い、ログインの分は Better Auth が作る形と同じ", () => {
    const ids = createOtpIdentifiers(SECRET)
    const plain = createKeyedHasher(SECRET, "authVerificationIdentifier")
    expect(ids.signIn("a@example.com")).toBe(plain("sign-in-otp-a@example.com"))
    expect(ids.emailChange("a@example.com")).toBe(plain("change-email-otp-a@example.com"))
    expect(ids.emailChange("a@example.com")).not.toBe(ids.signIn("a@example.com"))
  })
})
