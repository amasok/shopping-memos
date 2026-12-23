import { beforeAll, describe, expect, it } from "vitest"
import { generateGroupKey, toBase64Url } from "@/modules/e2ee/domain/crypto"
import { createDeviceKeys, rotation, startInput } from "@/test/groupKeyDevice"
import { rotateGroupKeyInputSchema, startGroupEncryptionInputSchema } from "../groupKeys"

const GROUP = "22222222-2222-4222-8222-222222222222"

describe("グループの鍵の入力", () => {
  let start: Awaited<ReturnType<typeof startInput>>
  let rotate: Awaited<ReturnType<typeof rotation>>["input"]

  beforeAll(async () => {
    const [a, b] = [await createDeviceKeys(crypto.randomUUID()), await createDeviceKeys(crypto.randomUUID())]
    const key = generateGroupKey(GROUP, 1)
    start = await startInput(key, a, [b])
    rotate = (await rotation(key, a, [b])).input
  })

  it("端末が作る形をそのまま受け付ける", () => {
    expect(startGroupEncryptionInputSchema.safeParse(start).success).toBe(true)
    expect(rotateGroupKeyInputSchema.safeParse(rotate).success).toBe(true)
  })

  it("知らない項目は断る（平文や鍵そのものを紛れ込ませない）", () => {
    expect(startGroupEncryptionInputSchema.safeParse({ ...start, groupKey: "x" }).success).toBe(false)
    expect(startGroupEncryptionInputSchema.safeParse({ ...start, self: { ...start.self, raw: "x" } }).success).toBe(false)
  })

  it.each([
    ["鍵の ID の形", { keyId: "short" }],
    ["通行の値の印の長さ", { accessHash: toBase64Url(new Uint8Array(31)) }],
    ["証しの長さ", { identityProof: toBase64Url(new Uint8Array(33)) }],
    ["グループの ID の形", { groupId: "" }],
  ])("%sが違えば断る", (_, over) => {
    expect(startGroupEncryptionInputSchema.safeParse({ ...start, ...over }).success).toBe(false)
  })

  it("版 1 への入れ替えと、大きすぎる版は断る", () => {
    for (const version of [0, 1, 1.5, 2 ** 31]) {
      expect(rotateGroupKeyInputSchema.safeParse({ ...rotate, version }).success).toBe(false)
    }
  })
})
