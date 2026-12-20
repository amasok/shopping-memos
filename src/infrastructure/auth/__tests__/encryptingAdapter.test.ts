// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import type { BetterAuthOptions, DBAdapter } from "better-auth/types"
import { encryptingAdapter } from "../encryptingAdapter"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"

/**
 * Better Auth の adapter を包む層（#297 の design D5b）の単体テスト。DB を通す確かめは encrypting-adapter.db.test.ts
 */

type Call = { method: string; args: Record<string, unknown> }

function fakeInner() {
  const calls: Call[] = []
  const method =
    (name: string, result: unknown) =>
    async (args: Record<string, unknown>) => {
      calls.push({ method: name, args })
      return result
    }
  const adapter = {
    id: "fake",
    create: method("create", { id: "new" }),
    findOne: method("findOne", { id: "u1" }),
    findMany: method("findMany", [{ id: "u1" }]),
    count: method("count", 1),
    update: method("update", { id: "u1" }),
    updateMany: method("updateMany", 1),
    delete: method("delete", undefined),
    deleteMany: method("deleteMany", 1),
    consumeOne: method("consumeOne", { id: "u1" }),
    incrementOne: method("incrementOne", { id: "u1" }),
    transaction: async <R>(cb: (trx: unknown) => Promise<R>) => cb(adapter),
  }
  return { adapter: adapter as unknown as DBAdapter, calls }
}

function setup(found: string | null = "u1") {
  const inner = fakeInner()
  const lookup = vi.fn<(email: string) => Promise<string | null>>(async () => found)
  const adapter = encryptingAdapter(() => inner.adapter, { findUserIdByEmail: lookup })({} as BetterAuthOptions)
  return { adapter, calls: inner.calls, lookup }
}

describe("encryptingAdapter", () => {
  it("ユーザーを email で探すときは HMAC で引いた ID の where に置き換える", async () => {
    const t = setup("u1")
    await t.adapter.findOne({ model: "user", where: [{ field: "email", value: "Taro@Example.com" }] })
    expect(t.lookup).toHaveBeenCalledWith("Taro@Example.com")
    expect(t.calls).toEqual([
      { method: "findOne", args: { model: "user", where: [{ field: "id", value: "u1", operator: "eq" }] } },
    ])
  })

  it("見つからなければ内側を呼ばずに「なし」を返す", async () => {
    const t = setup(null)
    const where = [{ field: "email", value: "taro@example.com" }]
    expect(await t.adapter.findOne({ model: "user", where })).toBeNull()
    expect(await t.adapter.findMany({ model: "user", where })).toEqual([])
    expect(await t.adapter.count({ model: "user", where })).toBe(0)
    expect(await t.adapter.update({ model: "user", where, update: { name: "x" } })).toBeNull()
    expect(await t.adapter.updateMany({ model: "user", where, update: { name: "x" } })).toBe(0)
    expect(await t.adapter.delete({ model: "user", where })).toBeUndefined()
    expect(await t.adapter.deleteMany({ model: "user", where })).toBe(0)
    expect(await t.adapter.consumeOne({ model: "user", where })).toBeNull()
    expect(await t.adapter.incrementOne({ model: "user", where, increment: { n: 1 } })).toBeNull()
    expect(t.calls).toEqual([])
  })

  it("email 以外の条件はそのまま残す", async () => {
    const t = setup("u1")
    await t.adapter.findMany({
      model: "user",
      where: [
        { field: "emailVerified", value: true },
        { field: "email", value: "taro@example.com", operator: "eq" },
      ],
    })
    expect(t.calls[0].args.where).toEqual([
      { field: "emailVerified", value: true },
      { field: "id", value: "u1", operator: "eq" },
    ])
  })

  it.each([
    [{ field: "email", value: "taro@example.com", operator: "contains" as const }],
    [{ field: "email", value: ["a@example.com"], operator: "in" as const }],
    [{ field: "email", value: "taro@example.com", operator: "ne" as const }],
    [{ field: "email", value: "taro@example.com", connector: "OR" as const }],
  ])("email を等号以外で使う where は断る（%o）", async (cond) => {
    const t = setup("u1")
    await expect(t.adapter.findMany({ model: "user", where: [cond] })).rejects.toThrow()
    expect(t.calls).toEqual([])
  })

  it("email での並びは断る", async () => {
    const t = setup("u1")
    await expect(
      t.adapter.findMany({ model: "user", sortBy: { field: "email", direction: "asc" } })
    ).rejects.toThrow()
  })

  it("新しいユーザーを作るときは emailHash も書く", async () => {
    const t = setup()
    await t.adapter.create({ model: "user", data: { email: "taro@example.com", name: "" } })
    expect(t.calls[0].args.data).toEqual({
      email: "taro@example.com",
      name: "",
      emailHash: emailLookupHash("taro@example.com"),
    })
  })

  it("正規化できないアドレスのユーザーは作らない（emailHash のない行を作らない）", async () => {
    const t = setup()
    await expect(t.adapter.create({ model: "user", data: { email: "not-an-email" } })).rejects.toThrow()
    expect(t.calls).toEqual([])
  })

  it("ユーザーの email を書き換えるときは emailHash も書く", async () => {
    const t = setup()
    await t.adapter.update({ model: "user", where: [{ field: "id", value: "u1" }], update: { email: "b@example.com" } })
    expect(t.calls[0].args.update).toEqual({ email: "b@example.com", emailHash: emailLookupHash("b@example.com") })
  })

  it("ほかのモデルの where と data はそのまま渡す", async () => {
    const t = setup()
    await t.adapter.findOne({ model: "verification", where: [{ field: "email", value: "x" }] })
    await t.adapter.create({ model: "session", data: { email: "x", userId: "u1" } })
    expect(t.lookup).not.toHaveBeenCalled()
    expect(t.calls.map((c) => c.args)).toEqual([
      { model: "verification", where: [{ field: "email", value: "x" }] },
      { model: "session", data: { email: "x", userId: "u1" } },
    ])
  })

  it("トランザクションの中の adapter も包む", async () => {
    const t = setup("u1")
    await t.adapter.transaction(async (trx) => {
      await trx.findOne({ model: "user", where: [{ field: "email", value: "taro@example.com" }] })
    })
    expect(t.calls[0].args.where).toEqual([{ field: "id", value: "u1", operator: "eq" }])
  })
})
