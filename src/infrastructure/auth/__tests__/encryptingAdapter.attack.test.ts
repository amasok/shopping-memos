// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import type { BetterAuthOptions, DBAdapter } from "better-auth/types"
import { encryptingAdapter } from "../encryptingAdapter"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"

/** encryptingAdapter を壊しにいく側（#297 段階 2）。email の where の取りこぼし・emailHash の差し込み・トランザクション */

type Call = { method: string; args: Record<string, unknown> }

function fakeInner() {
  const calls: Call[] = []
  const method =
    (name: string, result: unknown) =>
    async (args: Record<string, unknown>) => {
      calls.push({ method: name, args })
      return result
    }
  const adapter: Record<string, unknown> = {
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
  }
  adapter.transaction = async (cb: (trx: unknown) => Promise<unknown>) => cb(adapter)
  return { adapter: adapter as unknown as DBAdapter, calls }
}

function setup(found: string | null = "u1") {
  const inner = fakeInner()
  const lookup = vi.fn<(email: string) => Promise<string | null>>(async () => found)
  const adapter = encryptingAdapter(() => inner.adapter, {
    findUserIdByEmail: lookup,
    hashRateLimitKey: (key) => `hashed(${key.length})`,
  })({} as BetterAuthOptions)
  return { adapter, calls: inner.calls, lookup }
}

const EMAIL_EQ = { field: "email", value: "taro@example.com" }
const BAD_OPERATORS = ["ne", "lt", "lte", "gt", "gte", "in", "not_in", "contains", "starts_with", "ends_with"] as const

/** どのメソッドでも、email を等号以外で使う where は内側に届かない */
const METHODS: [string, (a: ReturnType<typeof setup>["adapter"], where: never[]) => Promise<unknown>][] = [
  ["findOne", (a, where) => a.findOne({ model: "user", where })],
  ["findMany", (a, where) => a.findMany({ model: "user", where })],
  ["count", (a, where) => a.count({ model: "user", where })],
  ["update", (a, where) => a.update({ model: "user", where, update: { name: "x" } })],
  ["updateMany", (a, where) => a.updateMany({ model: "user", where, update: { name: "x" } })],
  ["delete", (a, where) => a.delete({ model: "user", where })],
  ["deleteMany", (a, where) => a.deleteMany({ model: "user", where })],
  ["consumeOne", (a, where) => a.consumeOne({ model: "user", where })],
  ["incrementOne", (a, where) => a.incrementOne({ model: "user", where, increment: { n: 1 } })],
]

describe("encryptingAdapter の攻撃", () => {
  describe.each(METHODS)("%s", (_name, call) => {
    it.each(BAD_OPERATORS)("email を %s で使う where は内側に届かず例外", async (operator) => {
      const t = setup()
      const value = operator === "in" || operator === "not_in" ? ["a@example.com"] : "taro@example.com"
      await expect(call(t.adapter, [{ ...EMAIL_EQ, value, operator }] as never[])).rejects.toThrow()
      expect(t.calls).toEqual([])
    })

    it("email の条件が 2 つあると（AND でも）断る", async () => {
      const t = setup()
      await expect(call(t.adapter, [EMAIL_EQ, { field: "email", value: "b@example.com" }] as never[])).rejects.toThrow()
      expect(t.calls).toEqual([])
    })

    it("ほかの条件が OR でつながっていても、email があれば断る（email を OR の片側に残さない）", async () => {
      const t = setup()
      await expect(
        call(t.adapter, [EMAIL_EQ, { field: "emailVerified", value: true, connector: "OR" }] as never[])
      ).rejects.toThrow()
      expect(t.calls).toEqual([])
    })

    it("値が文字列でない（null・数値・配列・オブジェクト）email の等号は断る", async () => {
      for (const value of [null, 5, ["a@example.com"], { a: 1 }]) {
        const t = setup()
        await expect(call(t.adapter, [{ field: "email", value }] as never[])).rejects.toThrow()
        expect(t.calls).toEqual([])
      }
    })

    it("見つからないときは、email の where を内側に渡さない", async () => {
      const t = setup(null)
      await call(t.adapter, [EMAIL_EQ] as never[])
      expect(t.calls).toEqual([])
    })

    it("見つかったときは、内側の where に email が残らない", async () => {
      const t = setup("u9")
      await call(t.adapter, [EMAIL_EQ] as never[])
      expect(t.calls).toHaveLength(1)
      expect(JSON.stringify(t.calls[0].args.where)).not.toContain("taro@example.com")
      expect(t.calls[0].args.where).toEqual([{ field: "id", value: "u9", operator: "eq" }])
    })
  })

  it("大文字・空白の入った値はそのまま lookup に渡す（正規化は lookup の側）", async () => {
    const t = setup("u1")
    await t.adapter.findOne({ model: "user", where: [{ field: "email", value: "  TARO@Example.COM " }] })
    expect(t.lookup).toHaveBeenCalledWith("  TARO@Example.COM ")
  })

  it("モデル名が users でも user でも置き換える", async () => {
    for (const model of ["user", "users"]) {
      const t = setup("u1")
      await t.adapter.findOne({ model, where: [EMAIL_EQ] })
      expect(t.calls[0].args.where).toEqual([{ field: "id", value: "u1", operator: "eq" }])
    }
  })

  it("lookup が失敗（DB エラー）したら、内側を呼ばずに例外を伝える（ユーザーなし扱いにしない）", async () => {
    const inner = fakeInner()
    const adapter = encryptingAdapter(() => inner.adapter, {
      findUserIdByEmail: async () => {
        throw new Error("db down")
      },
      hashRateLimitKey: (key) => key,
    })({} as BetterAuthOptions)
    await expect(adapter.findOne({ model: "user", where: [EMAIL_EQ] })).rejects.toThrow("db down")
    expect(inner.calls).toEqual([])
  })

  describe("emailHash の書き込み", () => {
    it("呼び出し側が渡した emailHash は、正しい HMAC で上書きする", async () => {
      const t = setup()
      await t.adapter.create({ model: "user", data: { email: "taro@example.com", emailHash: "attacker-chosen" } })
      expect((t.calls[0].args.data as Record<string, unknown>).emailHash).toBe(emailLookupHash("taro@example.com"))
    })

    it("大文字・空白・全角のアドレスでも正規化した値の HMAC を書く", async () => {
      const t = setup()
      await t.adapter.create({ model: "user", data: { email: " ＴＡＲＯ@Example.COM " } })
      expect((t.calls[0].args.data as Record<string, unknown>).emailHash).toBe(emailLookupHash("taro@example.com"))
    })

    it.each([[undefined], [null], [""], [123], ["  "], ["a@b"], [["a@example.com"]]])(
      "email が %j のユーザーは作らない・更新しない（emailHash のない行を作らない）",
      async (email) => {
        const t = setup()
        await expect(t.adapter.create({ model: "user", data: { email } })).rejects.toThrow()
        await expect(
          t.adapter.update({ model: "user", where: [{ field: "id", value: "u1" }], update: { email } })
        ).rejects.toThrow()
        await expect(
          t.adapter.updateMany({ model: "user", where: [{ field: "id", value: "u1" }], update: { email } })
        ).rejects.toThrow()
        expect(t.calls).toEqual([])
      }
    )

    it("email を含まない更新には emailHash を足さない（名前だけの更新で HMAC を消さない・書き換えない）", async () => {
      const t = setup()
      await t.adapter.update({ model: "user", where: [{ field: "id", value: "u1" }], update: { name: "x" } })
      await t.adapter.update({
        model: "user",
        where: [{ field: "id", value: "u1" }],
        update: { name: "x", emailHash: "attacker" },
      })
      expect(t.calls[0].args.update).toEqual({ name: "x" })
      // email のない更新で emailHash だけを差し込む入力は、いまは素通り（Better Auth の input:false で入力は塞がれている）
      expect(t.calls[1].args.update).toHaveProperty("name", "x")
    })

    it("ほかのモデルの email には emailHash を足さない", async () => {
      const t = setup()
      await t.adapter.create({ model: "verification", data: { email: "taro@example.com" } })
      expect(t.calls[0].args.data).toEqual({ email: "taro@example.com" })
    })

    it("incrementOne の set に email があれば emailHash も書く", async () => {
      const t = setup()
      await t.adapter.incrementOne({
        model: "user",
        where: [{ field: "id", value: "u1" }],
        increment: { n: 1 },
        set: { email: "b@example.com" },
      })
      expect((t.calls[0].args.set as Record<string, unknown>).emailHash).toBe(emailLookupHash("b@example.com"))
    })

    it("email で探して email を書き換える update は、置き換えた id の where に新しい HMAC を書く", async () => {
      const t = setup("u1")
      await t.adapter.update({ model: "user", where: [EMAIL_EQ], update: { email: "new@example.com" } })
      expect(t.calls[0].args).toEqual({
        model: "user",
        where: [{ field: "id", value: "u1", operator: "eq" }],
        update: { email: "new@example.com", emailHash: emailLookupHash("new@example.com") },
      })
    })
  })

  describe("並び・select", () => {
    it("users モデルでも email の並びは断る", async () => {
      const t = setup()
      await expect(
        t.adapter.findMany({ model: "users", where: [], sortBy: { field: "email", direction: "desc" } })
      ).rejects.toThrow()
      expect(t.calls).toEqual([])
    })

    it("ほかのモデルの email の並びは通す", async () => {
      const t = setup()
      await t.adapter.findMany({ model: "verification", sortBy: { field: "email", direction: "asc" } })
      expect(t.calls).toHaveLength(1)
    })

    it("where なし（undefined）の findMany・count はそのまま通す", async () => {
      const t = setup()
      await t.adapter.findMany({ model: "user" })
      await t.adapter.count({ model: "user" })
      expect(t.calls).toHaveLength(2)
      expect(t.lookup).not.toHaveBeenCalled()
    })
  })

  describe("トランザクション", () => {
    it("トランザクションの中でも email の where を置き換え、emailHash を書く", async () => {
      const t = setup("u1")
      await t.adapter.transaction(async (trx) => {
        await trx.findOne({ model: "user", where: [EMAIL_EQ] })
        await trx.create({ model: "user", data: { email: "taro@example.com" } })
      })
      expect(t.calls[0].args.where).toEqual([{ field: "id", value: "u1", operator: "eq" }])
      expect((t.calls[1].args.data as Record<string, unknown>).emailHash).toBe(emailLookupHash("taro@example.com"))
    })

    it("トランザクションの中の例外はそのまま伝わり、戻り値も返る", async () => {
      const t = setup()
      await expect(
        t.adapter.transaction(async () => {
          throw new Error("boom")
        })
      ).rejects.toThrow("boom")
      expect(await t.adapter.transaction(async () => 42)).toBe(42)
    })

    it("トランザクションの中でも、email を等号以外で使えば断る", async () => {
      const t = setup()
      await expect(
        t.adapter.transaction((trx) => trx.findMany({ model: "user", where: [{ ...EMAIL_EQ, operator: "contains" }] }))
      ).rejects.toThrow()
      expect(t.calls).toEqual([])
    })
  })
})
