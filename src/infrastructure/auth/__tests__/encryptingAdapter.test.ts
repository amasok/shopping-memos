// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import type { BetterAuthOptions, DBAdapter } from "better-auth/types"
import { getTableColumns } from "drizzle-orm"
import { encryptingAdapter } from "../encryptingAdapter"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { EncryptedValueError, encryptedColumnInfo } from "@/infrastructure/db/drizzle/encryptedText"
import { authSessions, authVerifications } from "@/infrastructure/db/drizzle/schema"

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
  const adapter = encryptingAdapter(() => inner.adapter, {
    findUserIdByEmail: lookup,
    hashRateLimitKey: (key) => `h${key.length}`,
  })({} as BetterAuthOptions)
  return { adapter, calls: inner.calls, lookup }
}

describe("復号できない行がある一覧（Better Auth 1.7.31 は、消す前の読み取りの失敗を無視しない）", () => {
  const EXPIRED = [{ field: "expiresAt", value: new Date(0), operator: "lt" as const }]

  /** 列を絞らない読み取りだけが error で失敗する内側 */
  function unreadable(error: Error) {
    const findMany = vi.fn(async (args: { select?: string[] }) => {
      if (!args.select) throw error
      return [{ id: "row" }]
    })
    const adapter = encryptingAdapter(() => ({ ...fakeInner().adapter, findMany }) as unknown as DBAdapter, {
      findUserIdByEmail: async () => null,
      hashRateLimitKey: (key) => key,
    })({} as BetterAuthOptions)
    return { adapter, findMany }
  }

  it.each([
    ["session", ["ipAddress", "userAgent"]],
    ["verification", ["value"]],
  ])("%s は暗号化した列を除いて読み直し、空の一覧にしない", async (model, encrypted) => {
    const t = unreadable(new EncryptedValueError("x"))
    expect(await t.adapter.findMany({ model, where: EXPIRED, limit: 5 })).toEqual([{ id: "row" }])
    expect(t.findMany).toHaveBeenCalledTimes(2)
    const retry = t.findMany.mock.calls[1][0] as { select: string[] }
    expect(retry).toMatchObject({ model, where: EXPIRED, limit: 5 })
    for (const field of encrypted) expect(retry.select).not.toContain(field)
  })

  it("コードの照合（並べて読む）・ほかのモデル・ほかのエラーは、読み直さずに失敗する", async () => {
    const broken = new EncryptedValueError("x")
    const sortBy = { field: "createdAt", direction: "desc" as const }
    const a = unreadable(broken)
    await expect(a.adapter.findMany({ model: "verification", sortBy, limit: 1 })).rejects.toBe(broken)
    await expect(a.adapter.findMany({ model: "passkey" })).rejects.toBe(broken)
    expect(a.findMany).toHaveBeenCalledTimes(2)

    const down = new Error("connection lost")
    const b = unreadable(down)
    await expect(b.adapter.findMany({ model: "session" })).rejects.toBe(down)
    expect(b.findMany).toHaveBeenCalledTimes(1)
  })

  it("読み直す列に、schema の暗号化していない列がすべて入っている", async () => {
    for (const [model, table] of [["session", authSessions], ["verification", authVerifications]] as const) {
      const t = unreadable(new EncryptedValueError("x"))
      await t.adapter.findMany({ model })
      const plain = Object.entries(getTableColumns(table)).filter(([, column]) => !encryptedColumnInfo(column))
      const retry = t.findMany.mock.calls[1][0] as { select: string[] }
      expect([...retry.select].sort()).toEqual(plain.map(([name]) => name).sort())
    }
  })
})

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

  describe("回数制限のキー（#306）", () => {
    const KEY = "203.0.113.5|/sign-in/email-otp"
    const HASHED = `h${KEY.length}`

    it.each(["rateLimit", "rateLimits"])("%s の書き込みと where の key をハッシュにする", async (model) => {
      const t = setup()
      const where = [
        { field: "key", value: KEY },
        { field: "count", operator: "lt" as const, value: 3 },
      ]
      await t.adapter.create({ model, data: { key: KEY, count: 1, lastRequest: 5 } })
      await t.adapter.findMany({ model, where: [{ field: "key", value: KEY, operator: "eq" }] })
      await t.adapter.incrementOne({ model, where, increment: { count: 1 }, set: { lastRequest: 6 } })
      await t.adapter.update({ model, where, update: { key: KEY } })
      expect(t.calls.map((c) => c.args)).toEqual([
        { model, data: { key: HASHED, count: 1, lastRequest: 5 } },
        { model, where: [{ field: "key", value: HASHED, operator: "eq" }] },
        {
          model,
          where: [{ field: "key", value: HASHED }, where[1]],
          increment: { count: 1 },
          set: { lastRequest: 6 },
        },
        { model, where: [{ field: "key", value: HASHED }, where[1]], update: { key: HASHED } },
      ])
      expect(t.lookup).not.toHaveBeenCalled()
    })

    it("key のない条件（古い行の掃除）はそのまま渡す", async () => {
      const t = setup()
      const where = [{ field: "lastRequest", operator: "lt" as const, value: 1 }]
      await t.adapter.deleteMany({ model: "rateLimit", where })
      expect(t.calls[0].args).toEqual({ model: "rateLimit", where })
    })

    it.each([
      [{ field: "key", value: "203.0.113.5", operator: "starts_with" as const }],
      [{ field: "key", value: ["203.0.113.5|/x"], operator: "in" as const }],
      [{ field: "key", value: "203.0.113.5|/x", operator: "ne" as const }],
      [{ field: "key", value: null }],
    ])("key を等号以外で使うと例外になり、文言に値を出さない（%#）", async (cond) => {
      const t = setup()
      const error = await t.adapter.findMany({ model: "rateLimit", where: [cond] }).catch((e: Error) => e)
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).not.toContain("203.0.113.5")
      expect(t.calls).toEqual([])
    })

    it("key での並びは断る", async () => {
      const t = setup()
      await expect(
        t.adapter.findMany({ model: "rateLimit", sortBy: { field: "key", direction: "asc" } })
      ).rejects.toThrow()
    })

    it("ほかのモデルの key という列は触らない", async () => {
      const t = setup()
      await t.adapter.findOne({ model: "verification", where: [{ field: "key", value: KEY }] })
      expect(t.calls[0].args.where).toEqual([{ field: "key", value: KEY }])
    })
  })

  it("トランザクションの中の adapter も包む", async () => {
    const t = setup("u1")
    await t.adapter.transaction(async (trx) => {
      await trx.findOne({ model: "user", where: [{ field: "email", value: "taro@example.com" }] })
    })
    expect(t.calls[0].args.where).toEqual([{ field: "id", value: "u1", operator: "eq" }])
  })
})
