// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { hashAuthKey, toBase64Url } from "@/modules/e2ee/domain/crypto"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import type { McpScope } from "@/shared/schemas/mcpTokens"
import { createE2eeFixture, type KeyState } from "@/test/e2eeDb"
import { prepareMcpToken } from "@/test/mcpToken"
import { createNotices } from "@/test/noticesDb"

/**
 * 外部のエージェントのトークンの発行・一覧・取り消し・掃除（#304 の 1.4）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const notify = vi.hoisted(() => vi.fn(async () => {}))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/notifyUserById", () => ({ notifyUserById: notify }))

const DAY = 24 * 60 * 60 * 1000
const AUTH_KEY = toBase64Url(new Uint8Array(32).fill(5))
const WRONG_AUTH_KEY = toBase64Url(new Uint8Array(32).fill(9))

describe.skipIf(!TEST_DB_URL)("mcpTokens ルーター（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let router: typeof import("../mcpTokens").mcpTokensRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let notices: ReturnType<typeof createNotices>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    // ルーターは、読み込むときに環境を決める
    vi.stubEnv("VERCEL_ENV", "")
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    router = (await import("../mcpTokens")).mcpTokensRouter
    fixture = createE2eeFixture(db)
    notices = createNotices(db)
  })

  beforeEach(() => {
    notify.mockClear()
    resetRateLimiters()
    vi.stubEnv("MCP_SERVER", "on")
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    await fixture?.cleanup()
  })

  const caller = (userId: string) => router.createCaller({ userId })

  async function newUser(state: KeyState = "migrated", generation = 1) {
    const userId = await fixture.user(state, generation)
    await db
      .update(schema.e2eeKeySets)
      .set({ authKeyHash: await hashAuthKey(AUTH_KEY) })
      .where(drizzle.eq(schema.e2eeKeySets.userId, userId))
    return userId
  }

  async function inputFor(userId: string, generation = 1) {
    const prepared = await prepareMcpToken(userId, { generation })
    const { id, proofHash, wrappedDataKey } = prepared
    return { prepared, input: { id, proofHash, wrappedDataKey, authKey: AUTH_KEY, generation, name: "Muse", scopes: ["read" as const] } }
  }

  async function issue(userId: string) {
    const { prepared, input } = await inputFor(userId)
    await caller(userId).issue(input)
    return prepared
  }

  const rowsOf = (userId: string) =>
    db.select().from(schema.mcpTokens).where(drizzle.eq(schema.mcpTokens.userId, userId))
  const change = (id: string, values: Partial<typeof schema.mcpTokens.$inferInsert>) =>
    db.update(schema.mcpTokens).set(values).where(drizzle.eq(schema.mcpTokens.id, id))

  async function expectNothingIssued(userId: string) {
    expect(await rowsOf(userId)).toEqual([])
    expect(await notices.kindsOf(userId)).toEqual([])
    expect(notify).not.toHaveBeenCalled()
  }

  describe("発行", () => {
    it("90 日の、見るだけのトークンができ、お知らせとメールが届く。DB と応答に秘密は残らない", async () => {
      const userId = await newUser()
      const { prepared, input } = await inputFor(userId)
      const before = Date.now()
      const result = await caller(userId).issue(input)
      expect(result.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 90 * DAY)
      expect(result.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 90 * DAY)
      const rows = await rowsOf(userId)
      expect(rows).toMatchObject([
        { id: prepared.id, name: "Muse", scopes: ["read"], environment: "local", keyGeneration: 1, lastUsedAt: null },
      ])
      expect(await notices.kindsOf(userId)).toEqual(["mcp_token_created"])
      expect(notify).toHaveBeenCalledExactlyOnceWith(userId, expect.any(String), { kind: "mcp-token-created" })

      // 名前と包みは、サーバーの列の暗号化もかかっている
      const [raw] = (await db.execute(
        drizzle.sql`SELECT * FROM mcp_tokens WHERE id = ${prepared.id}`
      )) as unknown as Record<string, unknown>[]
      expect(JSON.stringify(raw)).not.toContain("Muse")
      expect(JSON.stringify(raw)).not.toContain(prepared.wrappedDataKey)
      for (const secret of prepared.secrets) expect(JSON.stringify([rows, raw, result])).not.toContain(secret)
    })

    it.each<[McpScope[]]>([
      [["read", "write"]],
      [["read", "delete"]],
      [["read", "groups"]],
      [["read", "write", "delete", "groups"]],
    ])(
      "「追加と変更」「削除」「グループの商品も」を付けたトークンも発行できる（%j）",
      async (scopes) => {
        const userId = await newUser()
        const { input } = await inputFor(userId)
        await caller(userId).issue({ ...input, scopes })
        expect(await rowsOf(userId)).toMatchObject([{ scopes }])
      }
    )

    it("ログインできるだけの人は発行できない", async () => {
      const userId = await newUser()
      const { input } = await inputFor(userId)
      await expect(caller(userId).issue({ ...input, authKey: WRONG_AUTH_KEY })).rejects.toMatchObject({
        message: "E2EE_AUTH_KEY_INVALID",
      })
      await expectNothingIssued(userId)
    })

    it.each<[KeyState, string]>([
      ["noKeys", "E2EE_NO_KEYS"],
      ["ready", "E2EE_MIGRATION_INCOMPLETE"],
      ["encrypting", "E2EE_MIGRATION_INCOMPLETE"],
    ])("移行の済んでいない人は発行できない（%s）", async (state, message) => {
      const userId = await newUser(state)
      await expect(caller(userId).issue((await inputFor(userId)).input)).rejects.toMatchObject({ message })
      await expectNothingIssued(userId)
    })

    it("前の世代の鍵で包んだトークンは発行できない", async () => {
      const userId = await newUser("migrated", 2)
      await expect(caller(userId).issue((await inputFor(userId, 1)).input)).rejects.toMatchObject({
        message: "E2EE_KEY_OUTDATED",
      })
      await expectNothingIssued(userId)
    })

    it.each(["", "off", "ON"])("MCP_SERVER が %j なら発行できない", async (value) => {
      vi.stubEnv("MCP_SERVER", value)
      const userId = await newUser()
      await expect(caller(userId).issue((await inputFor(userId)).input)).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "MCP_SERVER_OFF",
      })
      await expectNothingIssued(userId)
    })

    it("トークンの秘密や、この版にない許可を入れた要求は受け付けない", async () => {
      const userId = await newUser()
      const { prepared, input } = await inputFor(userId)
      for (const extra of [
        { token: prepared.token },
        { scopes: ["write"] },
        { scopes: ["read", "write", "write"] },
        { scopes: ["read", "admin"] },
        { scopes: ["delete"] },
        { scopes: ["write", "delete"] },
        { scopes: [] },
        { days: 365 },
        { name: " " },
        { id: prepared.id.toUpperCase().replace(/^./, "A") },
      ]) {
        await expect(caller(userId).issue({ ...input, ...extra } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
      }
      await expectNothingIssued(userId)
    })

    // 本当に重なったときのことは、接続が複数の src/modules/mcp/__tests__/token-limit-race.db.test.ts で確かめる
    it("6 つ目のトークンは断る。続けて 2 つ発行しても 5 つを超えない", async () => {
      const userId = await newUser()
      const issued = [await issue(userId), await issue(userId), await issue(userId), await issue(userId)]
      const inputs = [await inputFor(userId), await inputFor(userId)]
      const results = await Promise.allSettled(inputs.map(({ input }) => caller(userId).issue(input)))
      expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"])
      await expect(caller(userId).issue((await inputFor(userId)).input)).rejects.toMatchObject({
        message: "MCP_TOKEN_LIMIT",
      })
      expect(await rowsOf(userId)).toHaveLength(5)
      // 期限の切れたものと、ほかの環境のものは数えない
      await change(issued[0].id, { expiresAt: new Date(Date.now() - 1000) })
      await issue(userId)
      await change(issued[1].id, { environment: "production" })
      await issue(userId)
      expect(await rowsOf(userId)).toHaveLength(7)
    })

    it("同じ ID のトークンは、ほかの人のものでも作れず、元の行も変わらない", async () => {
      const [mine, other] = [await newUser(), await newUser()]
      const { id } = await issue(other)
      const { input } = await inputFor(mine)
      await expect(caller(mine).issue({ ...input, id })).rejects.toMatchObject({ code: "CONFLICT" })
      expect(await rowsOf(other)).toHaveLength(1)
      expect(await rowsOf(mine)).toEqual([])
      expect(await notices.kindsOf(mine)).toEqual([])
    })

    it("鍵を持つことを示せない発行は枠を減らさず、示せた発行は 24 時間 10 回まで", async () => {
      const userId = await newUser()
      const { input } = await inputFor(userId)
      for (let i = 0; i < 10; i++) {
        await expect(caller(userId).issue({ ...input, authKey: WRONG_AUTH_KEY })).rejects.toMatchObject({
          message: "E2EE_AUTH_KEY_INVALID",
        })
      }
      for (let i = 0; i < 10; i++) {
        const { id } = await issue(userId)
        await caller(userId).revoke({ id })
      }
      await expect(caller(userId).issue(input)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
      expect(await rowsOf(userId)).toEqual([])
    })
  })

  describe("一覧と取り消し", () => {
    it("取り消すと包みも消え、お知らせが残る。止めていても取り消せる", async () => {
      const userId = await newUser()
      const [first, second] = [await issue(userId), await issue(userId)]
      vi.stubEnv("MCP_SERVER", "off")
      const listed = await caller(userId).list()
      expect(listed.serverOn).toBe(false)
      expect(listed.tokens.map(({ id }) => id).sort()).toEqual([first.id, second.id].sort())
      expect(Object.keys(listed.tokens[0]).sort()).toEqual(["createdAt", "expiresAt", "id", "lastUsedAt", "name", "scopes"])

      await caller(userId).revoke({ id: first.id })
      expect((await rowsOf(userId)).map(({ id }) => id)).toEqual([second.id])
      expect(await notices.kindsOf(userId)).toEqual(["mcp_token_created", "mcp_token_revoked"])
    })

    it("全部取り消せる", async () => {
      const [userId, other] = [await newUser(), await newUser()]
      await issue(userId)
      await issue(userId)
      await issue(other)
      await caller(userId).revokeAll()
      expect(await rowsOf(userId)).toEqual([])
      expect(await rowsOf(other)).toHaveLength(1)
    })

    it("他人のトークンは見えず、取り消せない。ないトークンと同じ応答で、お知らせも増えない", async () => {
      const [me, other] = [await newUser(), await newUser()]
      const { id } = await issue(other)
      expect((await caller(me).list()).tokens).toEqual([])
      const answers = [await caller(me).revoke({ id }), await caller(me).revoke({ id: crypto.randomUUID() })]
      expect(answers[0]).toEqual(answers[1])
      expect(await rowsOf(other)).toHaveLength(1)
      expect(await notices.kindsOf(me)).toEqual([])
      expect(await notices.kindsOf(other)).toEqual(["mcp_token_created"])
    })

    it("ほかの環境のトークンは、一覧にも取り消しにも入らない", async () => {
      const userId = await newUser()
      const { id } = await issue(userId)
      await change(id, { environment: "production" })
      expect((await caller(userId).list()).tokens).toEqual([])
      await caller(userId).revoke({ id })
      await caller(userId).revokeAll()
      expect(await rowsOf(userId)).toHaveLength(1)
    })

    it("名前が読めない行も、一覧に出て取り消せる", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      const userId = await newUser()
      const { id } = await issue(userId)
      await db.execute(drizzle.sql`UPDATE mcp_tokens SET name = 's1.broken' WHERE id = ${id}`)
      expect((await caller(userId).list()).tokens).toMatchObject([{ id, name: null }])
      await caller(userId).revoke({ id })
      expect((await caller(userId).list()).tokens).toEqual([])
      log.mockRestore()
    })
  })

  it("鍵を作り直すとトークンが全部止まる（ほかの環境の行も消える）", async () => {
    const { DrizzleKeySetRepository } = await import("@/modules/e2ee/infrastructure/DrizzleKeySetRepository")
    const [userId, other] = [await newUser(), await newUser()]
    const { id } = await issue(userId)
    await issue(userId)
    await issue(other)
    await change(id, { environment: "production" })
    await new DrizzleKeySetRepository(db).withLock(userId, { create: false }, (locked) =>
      locked.executeReset(2, new Date())
    )
    expect(await rowsOf(userId)).toEqual([])
    expect(await rowsOf(other)).toHaveLength(1)
  })

  it("期限が切れた包みは消え、行は 30 日の間だけ残る", async () => {
    const { purgeAuthRecords } = await import("@/modules/identity/infrastructure/authRecordPurge")
    const userId = await newUser()
    const now = new Date()
    const at = (ms: number) => ({ expiresAt: new Date(now.getTime() + ms) })
    const [active, expired, old] = [await issue(userId), await issue(userId), await issue(userId)]
    await change(active.id, at(1000))
    await change(expired.id, at(-1000))
    await change(old.id, at(-30 * DAY - 1000))
    await purgeAuthRecords(db, now)
    const rows = new Map((await rowsOf(userId)).map((row) => [row.id, row.wrappedDataKey]))
    expect(rows).toEqual(
      new Map([
        [active.id, active.wrappedDataKey],
        [expired.id, null],
      ])
    )
  })
})
