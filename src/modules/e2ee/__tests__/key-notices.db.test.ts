// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createNotices } from "@/test/noticesDb"
import { deriveAuthKey, generateAccountKey, hashAuthKey } from "../domain/crypto"

/**
 * 暗号化の鍵の変更のお知らせ（#376 の 1.5）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const DAY = 24 * 60 * 60 * 1000
const wrap = (fill: number) => `w1.${Buffer.alloc(60, fill).toString("base64url")}`
const allowed = async () => {}

describe.skipIf(!TEST_DB_URL)("鍵の変更のお知らせ（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let fixture: ReturnType<typeof createE2eeFixture>
  let notices: ReturnType<typeof createNotices>
  let keys: import("../application/services/KeySetService").KeySetService
  let resets: import("../application/services/KeyResetService").KeyResetService
  let clock = Date.now()

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    schema = await import("@/infrastructure/db/drizzle/schema")
    client = (await import("postgres")).default(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    fixture = createE2eeFixture(db)
    notices = createNotices(db)
    const { DrizzleKeySetRepository } = await import("../infrastructure/DrizzleKeySetRepository")
    const { KeySetService } = await import("../application/services/KeySetService")
    const { KeyResetService } = await import("../application/services/KeyResetService")
    const shared = { repository: new DrizzleKeySetRepository(db), now: () => new Date(clock) }
    keys = new KeySetService({ ...shared, canStartEncryption: () => true })
    resets = new KeyResetService(shared)
  })
  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  async function prepared() {
    const userId = await fixture.user()
    const authKey = await deriveAuthKey(generateAccountKey(), userId)
    const input = { generation: 1, authKeyHash: await hashAuthKey(authKey), recoveryWrap: wrap(1), accountWrap: wrap(2), passkeyWraps: [] }
    await keys.setup(userId, input)
    const credentialId = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url")
    await db.insert(schema.passkeys).values({
      id: crypto.randomUUID(), userId, credentialID: credentialId, publicKey: "k", counter: 0, deviceType: "multiDevice", backedUp: true,
    })
    return { userId, authKey, credentialId }
  }

  // Scenario: 鍵と復旧キーの変更が届く
  it("鍵を開けるパスキーの追加・削除と復旧キーの作り直しが、1 件ずつ残る。準備では残らない", async () => {
    const { userId, authKey, credentialId } = await prepared()
    expect(await notices.of(userId)).toEqual([])
    await keys.addPasskeyWrap(userId, { authKey, credentialId, wrapped: wrap(3) }, allowed)
    const wrapId = (await keys.getKeySet(userId))!.wraps.find(({ kind }) => kind === "passkey")!.id
    await keys.deletePasskeyWrap(userId, { authKey, wrapId })
    await keys.replaceRecovery(userId, { authKey, wrapped: wrap(4) }, allowed)
    expect(await notices.kindsOf(userId)).toEqual(["key_passkey_added", "key_passkey_removed", "recovery_replaced"])
  })

  it("断られた変更では残らない", async () => {
    const { userId, authKey, credentialId } = await prepared()
    const limited = async () => {
      throw new Error("limited")
    }
    const refused = [
      () => keys.addPasskeyWrap(userId, { authKey: wrap(9), credentialId, wrapped: wrap(3) }, allowed),
      () => keys.addPasskeyWrap(userId, { authKey, credentialId, wrapped: wrap(3) }, limited),
      () => keys.addPasskeyWrap(userId, { authKey, credentialId: "none", wrapped: wrap(3) }, allowed),
      () => keys.replaceRecovery(userId, { authKey, wrapped: wrap(4) }, limited),
      () => keys.deletePasskeyWrap(userId, { authKey, wrapId: crypto.randomUUID() }),
      () => resets.cancel(userId, { authKey }),
      () => resets.execute(userId),
    ]
    for (const attempt of refused) await expect(attempt()).rejects.toThrow()
    expect(await notices.of(userId)).toEqual([])
  })

  // Scenario: 鍵の作り直しの流れが届く
  it("作り直しの申し込み・取り消し・実行が残り、二重の申し込みでは増えない", async () => {
    clock = Date.now()
    const { userId, authKey } = await prepared()
    await resets.request(userId)
    const before = await notices.of(userId)
    expect(before).toMatchObject([{ kind: "reset_requested" }])
    clock += DAY
    await resets.request(userId)
    expect(await notices.of(userId)).toEqual(before)
    await resets.cancel(userId, { authKey })
    expect(await notices.kindsOf(userId)).toEqual(["reset_cancelled", "reset_requested"])
    clock += 30 * DAY
    await resets.request(userId)
    clock += 8 * DAY
    await resets.execute(userId)
    expect(await notices.kindsOf(userId)).toEqual(["reset_cancelled", "reset_executed", "reset_requested"])
  })
})
