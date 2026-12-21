// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * 表示名の保存（identity.updateProfile）が、見えない文字だけの名前を断ることを、tRPC の router と実 DB で確かめる（#247）
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("表示名の保存: 見えない文字だけの名前（tRPC・実 DB）", () => {
  const me = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    identity: typeof import("@/infrastructure/trpc/routers/identity").identityRouter
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      identity: (await import("@/infrastructure/trpc/routers/identity")).identityRouter,
    }
    await ctx.db.insert(ctx.schema.users).values(withEmailHash({ id: me, email: `${me}@example.com`, name: "元の名前" }))
  })

  afterAll(async () => {
    if (!ctx) return
    await ctx.db.delete(ctx.schema.users).where(ctx.drizzle.eq(ctx.schema.users.id, me))
  })

  const caller = () => ctx.identity.createCaller({ userId: me, user: { id: me, name: "", email: `${me}@example.com` } })

  async function nameOf() {
    const [row] = await ctx.db
      .select({ name: ctx.schema.users.name })
      .from(ctx.schema.users)
      .where(ctx.drizzle.eq(ctx.schema.users.id, me))
    return row?.name
  }

  it.each([
    ["U+3164", "ㅤ"],
    ["U+FFA0", "ﾠ"],
    ["U+115F と U+1160", "ᅟᅠ"],
    ["U+2800 と空白", "⠀ ⠀"],
    ["異体字セレクタ", "️"],
  ])("%s だけの名前は断り、保存済みの名前は変わらない", async (_label, name) => {
    await expect(caller().updateProfile({ name })).rejects.toThrow("表示名を入力してください")
    expect(await nameOf()).toBe("元の名前")
  })

  it("見えない文字が普通の文字に混ざっていれば保存できる", async () => {
    await expect(caller().updateProfile({ name: "た⠀ろう" })).resolves.toEqual({ name: "た⠀ろう" })
    expect(await nameOf()).toBe("た⠀ろう")
  })
})
