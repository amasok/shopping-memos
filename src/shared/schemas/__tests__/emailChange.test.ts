// @vitest-environment node
import { describe, expect, it } from "vitest"
import { confirmEmailChangeInputSchema, startEmailChangeInputSchema } from "../emailChange"

describe("アドレスの変更の入力（#462）", () => {
  const start = { expectedUserId: "user-1", newEmail: " New@Example.COM " }

  it("アドレスを正規化する", () => {
    expect(startEmailChangeInputSchema.parse(start)).toEqual({ expectedUserId: "user-1", newEmail: "new@example.com" })
    expect(confirmEmailChangeInputSchema.parse({ ...start, code: "012345" })).toMatchObject({
      newEmail: "new@example.com",
      code: "012345",
    })
  })

  it.each([
    ["利用者がない", { newEmail: "a@example.com" }],
    ["形の違うアドレス", { ...start, newEmail: "a@" }],
    ["ASCII でないアドレス", { ...start, newEmail: "а@example.com" }],
    ["余計な項目", { ...start, userId: "user-2" }],
  ])("%s なら断る", (_name, input) => {
    expect(startEmailChangeInputSchema.safeParse(input).success).toBe(false)
  })

  it.each(["12345", "1234567", "12345a", "１２３４５６", "123456\n", ""])("6 桁の半角数字でないコード（%j）は断る", (code) => {
    expect(confirmEmailChangeInputSchema.safeParse({ ...start, code }).success).toBe(false)
  })
})
