import { describe, it, expect } from "vitest"
import {
  createGroupSchema,
  updateGroupSchema,
} from "../group"

describe("updateGroupSchema の平文の名前", () => {
  const id = "550e8400-e29b-41d4-a716-446655440000"

  it("50 文字までを受け入れ、空と 51 文字を拒否する", () => {
    expect(updateGroupSchema.safeParse({ id, name: "a".repeat(50) }).success).toBe(true)
    expect(updateGroupSchema.safeParse({ id, name: "" }).success).toBe(false)
    expect(updateGroupSchema.safeParse({ id, name: "a".repeat(51) }).success).toBe(false)
  })
})

describe("グループの名前の暗号文 (#300)", () => {
  const KEY = "A".repeat(16)
  const OTHER = "B".repeat(16)
  const id = "550e8400-e29b-41d4-a716-446655440000"
  const value = (keyId: string, bytes = 64) => `e1.g${keyId}.${Buffer.alloc(bytes, 1).toString("base64url")}`
  const b32 = Buffer.alloc(32, 2).toString("base64url")

  it("50 文字を超える暗号文でも、名前の変更に使える", () => {
    expect(value(KEY).length).toBeGreaterThan(50)
    expect(updateGroupSchema.safeParse({ id, name: value(KEY) }).success).toBe(true)
  })

  it("大きすぎる暗号文と、暗号文に見せかけた長い平文を断る", () => {
    expect(updateGroupSchema.safeParse({ id, name: value(KEY, 4000) }).success).toBe(false)
    expect(updateGroupSchema.safeParse({ id, name: `e1.g${KEY}.${"あ".repeat(60)}` }).success).toBe(false)
  })

  it("鍵の付いていない作成は断る（#438）", () => {
    expect(createGroupSchema.safeParse({ name: "家族" }).success).toBe(false)
    expect(createGroupSchema.safeParse({ name: value(KEY) }).success).toBe(false)
  })

  it("鍵を付けて作るときは、その鍵の名前だけを受け付ける", () => {
    const self = {
      publicKey: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url"),
      selfWrapped: `w1.${Buffer.alloc(60, 1).toString("base64url")}`,
      memberProof: b32,
    }
    const encryption = { groupId: id, identityProof: b32, keyId: KEY, accessHash: b32, self }
    expect(createGroupSchema.safeParse({ name: value(KEY), encryption }).success).toBe(true)
    expect(createGroupSchema.safeParse({ name: value(OTHER), encryption }).success).toBe(false)
    expect(createGroupSchema.safeParse({ name: "家族", encryption }).success).toBe(false)
    // 平文や鍵そのものを紛れ込ませない。証しの長さが違うものも断る
    for (const over of [{ groupKey: "x" }, { self: { ...self, raw: "x" } }, { identityProof: b32.slice(1) }]) {
      expect(createGroupSchema.safeParse({ name: value(KEY), encryption: { ...encryption, ...over } }).success).toBe(false)
    }
  })
})
