// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { withEmailHash } from "@/test/userRows"
import { KeySetService } from "../application/services/KeySetService"
import { DrizzleKeySetRepository } from "../infrastructure/DrizzleKeySetRepository"
import { generateAccountKey, deriveAuthKey, hashAuthKey, toBase64Url } from "../domain/crypto"

/**
 * 鍵の組の操作を、本当に同時に（別々の接続で）流す（#299）。
 * アプリの db はテストでは接続が 1 本で順番待ちになるので、ここでは 10 本の接続を作る
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const wrapOf = (n: number) => `w1.${toBase64Url(new Uint8Array(60).fill(n))}`

describe.skipIf(!TEST_DB_URL)("鍵の組の同時の操作（実 DB、複数の接続）", () => {
  let client: import("postgres").Sql
  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase<typeof import("@/infrastructure/db/drizzle/schema")>
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let service: KeySetService
  const userIds: string[] = []

  beforeAll(async () => {
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    service = new KeySetService({ repository: new DrizzleKeySetRepository(db), canStartEncryption: () => true })
  })

  afterAll(async () => {
    if (db && userIds.length) await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds))
    await client?.end()
  })

  async function newUser() {
    const userId = crypto.randomUUID()
    userIds.push(userId)
    await db.insert(schema.users).values(withEmailHash({ id: userId, email: `${userId}@example.com` }))
    const authKey = await deriveAuthKey(generateAccountKey(), userId)
    const input = {
      generation: 1,
      authKeyHash: await hashAuthKey(authKey),
      recoveryWrap: wrapOf(1),
      accountWrap: wrapOf(2),
      passkeyWraps: [],
    }
    return { userId, authKey, input }
  }

  async function addPasskey(userId: string) {
    const credentialId = toBase64Url(crypto.getRandomValues(new Uint8Array(16)))
    await db.insert(schema.passkeys).values({
      id: crypto.randomUUID(),
      userId,
      credentialID: credentialId,
      publicKey: "k",
      counter: 0,
      deviceType: "multiDevice",
      backedUp: true,
    })
    return credentialId
  }

  const wrapsOf = (userId: string) =>
    db.select().from(schema.e2eeKeyWraps).where(drizzle.eq(schema.e2eeKeyWraps.userId, userId))
  const activeOf = async (userId: string, kind: string) =>
    (await wrapsOf(userId)).filter((w) => w.kind === kind && w.deletedAt === null)

  it("違う組の準備を同時に 8 回送ると、勝つのは 1 つで、包みは混ざらない", async () => {
    const { userId, input } = await newUser()
    const inputs = Array.from({ length: 8 }, (_, i) => ({
      ...input,
      authKeyHash: toBase64Url(new Uint8Array(32).fill(i + 1)),
      recoveryWrap: wrapOf(10 + i),
      accountWrap: wrapOf(30 + i),
    }))
    const results = await Promise.allSettled(inputs.map((i) => service.setup(userId, i)))
    const winners = inputs.filter((_, i) => results[i].status === "fulfilled")
    expect(winners).toHaveLength(1)
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: E2EE_ERRORS.keysExist })
    expect((await wrapsOf(userId)).map((w) => w.wrapped).sort()).toEqual(
      [winners[0].recoveryWrap, winners[0].accountWrap].sort()
    )
  })

  it("同じ内容の準備が同時に届いても（送り直し）全部成功し、行は増えない", async () => {
    const { userId, input } = await newUser()
    const results = await Promise.all(Array.from({ length: 5 }, () => service.setup(userId, input)))
    expect(results.map((r) => r.generation)).toEqual(Array(5).fill(1))
    // 新しい鍵の組ができたのは 1 回だけ（通知も 1 通だけ）
    expect(results.filter((r) => r.created)).toHaveLength(1)
    expect(await wrapsOf(userId)).toHaveLength(2)
  })

  it("復旧キーの作り直しを同時に送ると全部成功し、使える包みは 1 つだけ", async () => {
    const { userId, authKey, input } = await newUser()
    await service.setup(userId, input)
    await Promise.all([3, 4, 5, 6, 7].map((n) => service.replaceRecovery(userId, { authKey, wrapped: wrapOf(n) }, async () => {})))
    expect(await activeOf(userId, "recovery")).toHaveLength(1)
    expect((await wrapsOf(userId)).filter((w) => w.kind === "recovery")).toHaveLength(6)
  })

  it("同じパスキーの包みを同時に足すと、1 つだけ入る", async () => {
    const { userId, authKey, input } = await newUser()
    await service.setup(userId, input)
    const credentialId = await addPasskey(userId)
    const results = await Promise.allSettled(
      [3, 4, 5, 6].map((n) => service.addPasskeyWrap(userId, { authKey, credentialId, wrapped: wrapOf(n) }, async () => {}))
    )
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: E2EE_ERRORS.wrapExists })
    expect(await activeOf(userId, "passkey")).toHaveLength(1)
  })

  it("暗号化の開始を同時に呼ぶと、どれも同じ最初の時刻を返す", async () => {
    const { userId, input } = await newUser()
    await service.setup(userId, input)
    let tick = 0
    const ticking = new KeySetService({
      repository: new DrizzleKeySetRepository(db),
      canStartEncryption: () => true,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    })
    const results = await Promise.all(Array.from({ length: 6 }, () => ticking.startEncryption(userId)))
    expect(new Set(results.map((r) => r.encryptionStartedAt.getTime())).size).toBe(1)
  })
})
