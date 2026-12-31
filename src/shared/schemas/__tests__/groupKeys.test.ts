import { beforeAll, describe, expect, it } from "vitest"
import { generateGroupKey, toBase64Url } from "@/modules/e2ee/domain/crypto"
import { createDeviceKeys, rotation } from "@/test/groupKeyDevice"
import { rotateGroupKeyInputSchema } from "../groupKeys"

const GROUP = "22222222-2222-4222-8222-222222222222"

describe("グループの鍵の入力", () => {
  let rotate: Awaited<ReturnType<typeof rotation>>["input"]
  const accepts = (over: object = {}) => rotateGroupKeyInputSchema.safeParse({ ...rotate, ...over }).success

  beforeAll(async () => {
    const [a, b] = [await createDeviceKeys(crypto.randomUUID()), await createDeviceKeys(crypto.randomUUID())]
    rotate = (await rotation(generateGroupKey(GROUP, 1), a, [b])).input
  })

  it("端末が作る形をそのまま受け付ける", () => {
    expect(accepts()).toBe(true)
  })

  it("知らない項目は断る（平文や鍵そのものを紛れ込ませない）", () => {
    expect(accepts({ groupKey: "x" })).toBe(false)
    expect(accepts({ self: { ...rotate.self, raw: "x" } })).toBe(false)
    expect(accepts({ others: [{ ...rotate.others[0], raw: "x" }] })).toBe(false)
  })

  it.each([
    ["鍵の ID の形", { newKeyId: "short" }],
    ["通行の値の印の長さ", { accessHash: toBase64Url(new Uint8Array(31)) }],
    ["通行の値の長さ", { accessValue: toBase64Url(new Uint8Array(33)) }],
    ["グループの ID の形", { groupId: "" }],
  ])("%sが違えば断る", (_, over) => {
    expect(accepts(over)).toBe(false)
  })

  it("版 1 への入れ替えと、大きすぎる版は断る", () => {
    for (const version of [0, 1, 1.5, 2 ** 31]) expect(accepts({ version })).toBe(false)
  })
})
