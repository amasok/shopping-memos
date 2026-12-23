import { describe, expect, it } from "vitest"
import { inviteByEmailInputSchema, joinByQrInputSchema, openQrInputSchema, requestJoinInputSchema } from "../groupInvites"

const id = "22222222-2222-4222-8222-222222222222"
const bytes32 = "A".repeat(43)

describe("グループの招待の入力（#300）", () => {
  it("アドレスは前後の空白と大文字をそろえる", () => {
    expect(inviteByEmailInputSchema.parse({ groupId: id, email: " Jiro@Example.com " }).email).toBe("jiro@example.com")
  })

  it("アドレスの形でない値・改行を含む値は断る", () => {
    for (const email of ["", "jiro", "jiro@example.com\r\nBcc: x@example.com"]) {
      expect(inviteByEmailInputSchema.safeParse({ groupId: id, email }).success).toBe(false)
    }
  })

  it("QR の秘密など、決めていない値が混ざっていれば断る", () => {
    expect(openQrInputSchema.safeParse({ lookupValue: bytes32 }).success).toBe(true)
    expect(openQrInputSchema.safeParse({ lookupValue: bytes32, secret: bytes32 }).success).toBe(false)
    expect(joinByQrInputSchema.safeParse({ lookupValue: bytes32 }).success).toBe(false)
  })

  it("長さの違う本人の値は断る", () => {
    const input = { inviteId: id, identityProof: "A".repeat(42), publicKey: `B${"A".repeat(86)}` }
    expect(requestJoinInputSchema.safeParse(input).success).toBe(false)
  })
})
