// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { e1g } from "@/test/e2eeDb"
import { withEmailHash } from "@/test/userRows"

/**
 * 商品の作成のトランザクション（#279）を壊しにいく実 DB のテスト。sync.push の不正なタグ
 * （tRPC の createItem とリポジトリの create は #62 O11 で消した）
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

const GROUP_KEY_ID = "AAAAAAAAAAAAAAA1"
const ENCRYPTED = { currentKeyId: GROUP_KEY_ID, encryptionStartedAt: new Date(), migratedAt: new Date() }

describe.skipIf(!TEST_DB_URL)("商品の作成のトランザクション: 攻撃（実 DB）", () => {
  const owner = crypto.randomUUID()
  const stranger = crypto.randomUUID()
  const group = crypto.randomUUID()
  const otherGroup = crypto.randomUUID()
  const personalTag = crypto.randomUUID()
  const groupTag = crypto.randomUUID()
  const otherGroupTag = crypto.randomUUID()
  const deletedTag = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      push: (await import("@/modules/sync/application/services/SyncPushService")).syncPushService,
    }
    const { db, schema } = ctx
    await db.insert(schema.users).values(withEmailHash([owner, stranger].map((u) => ({ id: u, email: `${u}@example.com` }))))
    await db.insert(schema.groups).values([
      { id: group, name: "g", ...ENCRYPTED },
      { id: otherGroup, name: "o", ...ENCRYPTED },
    ])
    await db.insert(schema.groupMembers).values([
      { id: crypto.randomUUID(), groupId: group, userId: owner },
      { id: crypto.randomUUID(), groupId: otherGroup, userId: stranger },
    ])
    await db.insert(schema.tags).values([
      { id: personalTag, name: "個人", userId: owner },
      { id: groupTag, name: "グループ", userId: owner, groupId: group },
      { id: otherGroupTag, name: "他グループ", userId: stranger, groupId: otherGroup },
      { id: deletedTag, name: "削除済み", userId: owner, deletedAt: new Date() },
    ])
  })

  afterAll(async () => {
    if (!ctx) return
    const { db, schema, drizzle } = ctx
    await db.delete(schema.syncOperations).where(drizzle.inArray(schema.syncOperations.userId, [owner, stranger]))
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, [owner, stranger]))
    await db.delete(schema.groups).where(drizzle.inArray(schema.groups.id, [group, otherGroup]))
  })

  async function rawItem(id: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.items).where(drizzle.eq(schema.items.id, id))
    return row
  }
  async function links(id: string) {
    const { db, schema, drizzle } = ctx
    const rows = await db.select().from(schema.itemTags).where(drizzle.eq(schema.itemTags.itemId, id))
    return rows.map((r) => r.tagId).sort()
  }

  it("sync.push: 存在しないタグを付けた item の create は、拒否され、商品が残らない", async () => {
    const entityId = crypto.randomUUID()

    const { results } = await ctx.push.push(owner, [
      {
        opId: crypto.randomUUID(),
        entity: "item",
        type: "create",
        entityId,
        clientTime: "2026-01-01T00:00:00.000Z",
        patch: { name: "牛乳", tagIds: [crypto.randomUUID()] },
      },
    ])

    expect(results[0]).toMatchObject({ status: "rejected" })
    expect(await rawItem(entityId)).toBeUndefined()
    expect(await links(entityId)).toEqual([])
  })

  it("sync.push: ほかのグループのタグを付けた item の create は、拒否され、商品が残らない", async () => {
    const entityId = crypto.randomUUID()

    const { results } = await ctx.push.push(owner, [
      {
        opId: crypto.randomUUID(),
        entity: "item",
        type: "create",
        entityId,
        clientTime: "2026-01-01T00:00:00.000Z",
        patch: { name: e1g(GROUP_KEY_ID), groupId: group, tagIds: [otherGroupTag] },
      },
    ], 4)

    expect(results[0]).toMatchObject({ status: "rejected", reason: "invalid_reference" })
    expect(await rawItem(entityId)).toBeUndefined()
  })

  it("sync.push: 重複したタグ ID を付けた item の create は、商品が半端に残らない", async () => {
    const entityId = crypto.randomUUID()

    const { results } = await ctx.push
      .push(owner, [
        {
          opId: crypto.randomUUID(),
          entity: "item",
          type: "create",
          entityId,
          clientTime: "2026-01-01T00:00:00.000Z",
          patch: { name: "牛乳", tagIds: [personalTag, personalTag] },
        },
      ])
      .catch(() => ({ results: [{ status: "threw" }] }))

    const row = await rawItem(entityId)
    if (results[0].status === "applied") {
      expect(row).toBeDefined()
      expect(await links(entityId)).toEqual([personalTag])
    } else {
      expect(row).toBeUndefined()
      expect(await links(entityId)).toEqual([])
    }
  })
})
