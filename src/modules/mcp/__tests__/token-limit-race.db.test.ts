// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { hashAuthKey, toBase64Url } from "@/modules/e2ee/domain/crypto"
import { MAX_MCP_TOKENS } from "@/shared/schemas/mcpTokens"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture } from "@/test/e2eeDb"
import { prepareMcpToken } from "@/test/mcpToken"

/**
 * 同時に発行しても、使えるトークンが上限を超えないこと（#304）を、複数の接続の実 DB で確かめる。
 * アプリの db は、テストでは接続が 1 本で、ロックがなくても順に動いてしまう
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const AUTH_KEY = toBase64Url(new Uint8Array(32).fill(5))

describe.skipIf(!TEST_DB_URL)("トークンの同時の発行（実 DB、複数の接続）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let fixture: ReturnType<typeof createE2eeFixture>
  let service: import("../application/services/McpTokenService").McpTokenService

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    client = postgres(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    fixture = createE2eeFixture(db)
    const { McpTokenService } = await import("../application/services/McpTokenService")
    const { DrizzleMcpTokenRepository } = await import("../infrastructure/DrizzleMcpTokenRepository")
    service = new McpTokenService({ repository: new DrizzleMcpTokenRepository(db, "local"), isServerOn: () => true })
  })

  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  async function issue(userId: string) {
    const { id, proofHash, wrappedDataKey } = await prepareMcpToken(userId)
    const input = { id, proofHash, wrappedDataKey, authKey: AUTH_KEY, generation: 1, name: "Muse", days: 90 as const }
    return service.issue(userId, { ...input, scopes: ["read"] }, async () => {})
  }

  it("残り 1 つのときに 2 つ重なっても、鍵の組のロックで順に並び、1 つだけが通る", async () => {
    const userId = await fixture.user("migrated")
    const ownKeySet = eq(schema.e2eeKeySets.userId, userId)
    await db.update(schema.e2eeKeySets).set({ authKeyHash: await hashAuthKey(AUTH_KEY) }).where(ownKeySet)
    for (let i = 0; i < MAX_MCP_TOKENS - 1; i++) await issue(userId)

    let both: Promise<PromiseSettledResult<unknown>[]> | undefined
    await db.transaction(async (tx) => {
      await tx.select().from(schema.e2eeKeySets).where(ownKeySet).for("update")
      const running = [issue(userId), issue(userId)]
      both = Promise.allSettled(running)
      // 2 つとも、数える前にロックを待つ
      await waitUntilBlocked(running)
    })

    const results = await both!
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"])
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({ reason: { code: "MCP_TOKEN_LIMIT" } })
    const rows = await db.select().from(schema.mcpTokens).where(eq(schema.mcpTokens.userId, userId))
    expect(rows).toHaveLength(MAX_MCP_TOKENS)
  })
})
