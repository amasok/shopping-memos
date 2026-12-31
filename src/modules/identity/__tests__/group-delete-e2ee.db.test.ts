// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { SYNC_WRITE_LIMITS } from "@/infrastructure/db/syncWriteWindow"
import { createE2eeFixture, e1, groupE1 } from "@/test/e2eeDb"

/**
 * グループを消したときの行の扱い（#299 の 1.9）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const OLD = new Date("2026-01-01T00:00:00Z")

describe.skipIf(!TEST_DB_URL)("グループの削除と E2EE（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let groups: import("../infrastructure/repositories/DrizzleGroupRepository").DrizzleGroupRepository
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    groups = (await import("../infrastructure/repositories/DrizzleGroupRepository")).groupRepository
    fixture = createE2eeFixture(db)
  })

  afterAll(async () => {
    await fixture?.cleanup()
  })

  const migratedAt = async (userId: string) =>
    (await db.select().from(schema.e2eeKeySets).where(eq(schema.e2eeKeySets.userId, userId)))[0].migratedAt

  async function read(ids: { item: string; tag: string; list: string; listItem: string }) {
    const one = async <T,>(rows: Promise<T[]>) => (await rows)[0]
    return [
      await one(db.select().from(schema.items).where(eq(schema.items.id, ids.item))),
      await one(db.select().from(schema.tags).where(eq(schema.tags.id, ids.tag))),
      await one(db.select().from(schema.shoppingLists).where(eq(schema.shoppingLists.id, ids.list))),
      await one(db.select().from(schema.listItems).where(eq(schema.listItems.id, ids.listItem))),
    ]
  }

  it("グループを消すとその行は作った人の個人の行になり、updated_at が進む。値は変わらず、移行は開き直さない", async () => {
    const [owner, member, idle] = [
      await fixture.user("migrated"),
      await fixture.user("migrated"),
      await fixture.user("migrated"),
    ]
    const group = await fixture.group(owner, member, idle)
    const otherGroup = await fixture.group(owner)
    const name = groupE1(group)
    const [ofOwner, ofMember] = [await fixture.rows(owner, group, name), await fixture.rows(member, group, name)]
    const personal = await fixture.rows(owner, null, e1())
    const inOther = await fixture.rows(owner, otherGroup, groupE1(otherGroup))
    // 論理削除された行も、持ち主が決まらないまま残さない
    await db.update(schema.items).set({ deletedAt: OLD }).where(eq(schema.items.id, ofMember.item))

    await groups.delete(group)

    expect(await db.select().from(schema.groups).where(eq(schema.groups.id, group))).toEqual([])
    for (const [userId, rows] of [[owner, ofOwner], [member, ofMember]] as const) {
      for (const row of await read(rows)) {
        expect(row).toMatchObject({ groupId: null, userId, name })
        expect(row.updatedAt.getTime()).toBeGreaterThan(OLD.getTime())
        expect(row.fieldModifiedAt).toEqual({ name: "2026-01-01T00:00:00.000Z" })
      }
    }
    expect((await read(ofMember))[0].deletedAt).toEqual(OLD)
    for (const row of await read(personal)) expect(row.updatedAt).toEqual(OLD)
    for (const row of await read(inOther)) expect(row).toMatchObject({ groupId: otherGroup, updatedAt: OLD })
    for (const userId of [owner, member, idle]) expect(await migratedAt(userId)).not.toBeNull()
  })

  it("持ち主の違うタグとの結び付きだけを外し、商品もタグも消さない（#330）", async () => {
    const [owner, member] = [await fixture.user(), await fixture.user()]
    const [group, otherGroup] = [await fixture.group(owner, member), await fixture.group(owner, member)]
    const [ofOwner, ofMember] = [await fixture.rows(owner, group, "牛乳"), await fixture.rows(member, group, "卵")]
    // 消さないグループの、作った人の違う結び付き
    const [kept, keptOther] = [await fixture.rows(owner, otherGroup, "米"), await fixture.rows(member, otherGroup, "塩")]
    await db.insert(schema.itemTags).values([
      { itemId: ofOwner.item, tagId: ofMember.tag },
      { itemId: ofMember.item, tagId: ofOwner.tag },
      { itemId: kept.item, tagId: keptOther.tag },
    ])
    const tagIdsOf = async (itemId: string) =>
      (await db.select().from(schema.itemTags).where(eq(schema.itemTags.itemId, itemId))).map((link) => link.tagId)

    await groups.delete(group)

    expect(await tagIdsOf(ofOwner.item)).toEqual([ofOwner.tag])
    expect(await tagIdsOf(ofMember.item)).toEqual([ofMember.tag])
    expect((await tagIdsOf(kept.item)).sort()).toEqual([kept.tag, keptOther.tag].sort())
    for (const row of [...(await read(ofOwner)), ...(await read(ofMember))]) {
      // updated_at が進むので、結び付きの変化も pull で端末に届く
      expect(row).toMatchObject({ groupId: null, deletedAt: null })
      expect(row.updatedAt.getTime()).toBeGreaterThan(OLD.getTime())
    }
  })

  it("時間の上限を超えたら、グループも行も元のまま戻し、もう一度消せる", async () => {
    const [owner, member] = [await fixture.user(), await fixture.user()]
    const group = await fixture.group(owner, member)
    const rows = await fixture.rows(member, group, "牛乳")
    const before = await read(rows)
    const { DrizzleGroupRepository } = await import("../infrastructure/repositories/DrizzleGroupRepository")

    // 上限を 0 にすると、必ず超える
    const limited = new DrizzleGroupRepository({ ...SYNC_WRITE_LIMITS, totalMs: 0 })
    await expect(limited.delete(group)).rejects.toThrow("取り消しました")
    expect(await db.select().from(schema.groups).where(eq(schema.groups.id, group))).toHaveLength(1)
    expect(await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, group))).toHaveLength(2)
    expect(await read(rows)).toEqual(before)

    await groups.delete(group)
    for (const row of await read(rows)) expect(row).toMatchObject({ groupId: null, userId: member })
  })

  it("ないグループを消してもエラーにならない", async () => {
    await expect(groups.delete(crypto.randomUUID())).resolves.toBeUndefined()
  })
})
