// @vitest-environment node
import { describe, expect, it } from "vitest"
import { createE2eeFixture } from "@/test/e2eeDb"

describe.skipIf(!process.env.DB_TEST_URL)("暗号化したグループの操作の記録（実 DB）", () => {
  it("断られた作成の後の更新の平文が、記録に残らない", async () => {
    process.env.DATABASE_URL = process.env.DB_TEST_URL
    const { db } = await import("@/infrastructure/db/drizzle/client")
    const schema = await import("@/infrastructure/db/drizzle/schema")
    const { eq } = await import("drizzle-orm")
    const { syncPushService } = await import("../application/services/SyncPushService")
    const fixture = createE2eeFixture(db)
    // 別のグループの削除で、移行済みでなくなったメンバー
    const user = await fixture.user("encrypting")
    const groupId = await fixture.group(user)
    await db.update(schema.groups).set({ currentKeyId: "AAAAAAAAAAAAAAA1", encryptionStartedAt: new Date(), migratedAt: new Date() }).where(eq(schema.groups.id, groupId))
    // 切り替えを始めると、メンバーの全員に付く印（groupKeys.start）
    await db.update(schema.e2eeKeySets).set({ groupEncryptedAt: new Date() }).where(eq(schema.e2eeKeySets.userId, user))
    const id = crypto.randomUUID()
    const base = { entity: "item" as const, entityId: id, clientTime: new Date().toISOString() }
    const ops = [
      { ...base, opId: crypto.randomUUID(), type: "create" as const, patch: { name: "平文の牛乳", groupId } },
      { ...base, opId: crypto.randomUUID(), type: "update" as const, patch: { name: "平文の豆乳" } },
    ]
    const { results } = await syncPushService.push(user, ops, 4)
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"])
    const logs = await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, user))
    const text = JSON.stringify(logs)
    await fixture.cleanup()
    expect(text).not.toContain("平文の")
  })
})
