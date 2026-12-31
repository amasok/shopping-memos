// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createE2eeFixture, groupE1 } from "@/test/e2eeDb"

/**
 * グループの読み書きが返す列（#300 の 1.3）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const COLUMNS = ["createdAt", "id", "name", "updatedAt"]

describe.skipIf(!TEST_DB_URL)("グループの列（実 DB）", () => {
  let repository: InstanceType<typeof import("../infrastructure/repositories/DrizzleGroupRepository").DrizzleGroupRepository>
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const { db } = await import("@/infrastructure/db/drizzle/client")
    const { DrizzleGroupRepository } = await import("../infrastructure/repositories/DrizzleGroupRepository")
    repository = new DrizzleGroupRepository()
    fixture = createE2eeFixture(db)
  })

  afterAll(async () => {
    await fixture?.cleanup()
  })

  it("暗号化の状態の列と、使わなくなった招待の列は、画面への応答に混ざらない", async () => {
    const user = await fixture.user()
    const id = await fixture.group(user)
    const created = await repository.createEncrypted({ id: crypto.randomUUID(), name: "友だち", ownerId: user }, async () => {})
    fixture.trackGroup(created!.id)
    const updated = await repository.update({ id, name: groupE1(id) })
    await repository.delete(created!.id, { confirmDataLoss: true })
    for (const group of [created, updated]) expect(Object.keys(group!).sort()).toEqual(COLUMNS)
    const [listed] = await repository.findByUserId(user)
    expect(Object.keys(listed).sort()).toEqual([...COLUMNS, "memberCount"].sort())
  })
})
