// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { generateGroupKey } from "@/modules/e2ee/domain/crypto"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { distribution, groupValue, runReset, type TestDevice } from "@/test/groupKeyDevice"

/**
 * 暗号化したグループの削除で行を失わないこと・持ち主を取り違えないこと（#300 の 1.7）と、平文のグループが
 * 変わらないことを確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

// 開発用の db は接続が 1 本で、トランザクションが直列になる。同時実行を本当に重ねるため、10 本にする
vi.mock("@/infrastructure/db/drizzle/client", async () => {
  const postgres = (await import("postgres")).default
  const { drizzle } = await import("drizzle-orm/postgres-js")
  const schema = await import("@/infrastructure/db/drizzle/schema")
  const url = process.env.DB_TEST_URL ?? "postgresql://dummy:dummy@localhost:5432/dummy"
  return { db: drizzle(postgres(url, { max: 10, prepare: false, onnotice: () => {} }), { schema }) }
})
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("暗号化したグループの削除への攻撃（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let router: typeof import("@/infrastructure/trpc/routers/identity").identityRouter
  let push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  let pull: typeof import("@/modules/sync/application/services/SyncPullService").syncPullService
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    router = (await import("@/infrastructure/trpc/routers/identity")).identityRouter
    push = (await import("@/modules/sync/application/services/SyncPushService")).syncPushService
    pull = (await import("@/modules/sync/application/services/SyncPullService")).syncPullService
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
  })

  beforeEach(() => {
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    resetRateLimiters()
  })
  afterEach(() => vi.unstubAllEnvs())
  afterAll(async () => {
    await fixture?.cleanup()
  })

  const caller = (userId: string) => router.createCaller({ userId, clientIp: "203.0.113.9" } as never)
  const itemOf = async (id: string) => (await db.select().from(schema.items).where(eq(schema.items.id, id)))[0]
  const listOf = async (id: string) =>
    (await db.select().from(schema.shoppingLists).where(eq(schema.shoppingLists.id, id)))[0]
  const listItemOf = async (id: string) =>
    (await db.select().from(schema.listItems).where(eq(schema.listItems.id, id)))[0]
  const keySetOf = async (userId: string) =>
    (await db.select().from(schema.e2eeKeySets).where(eq(schema.e2eeKeySets.userId, userId)))[0]
  type Rows = Awaited<ReturnType<typeof fixture.rows>>

  it("鍵を持つ人が 1 人もいないグループは、確かめるまで消せず、確かめると暗号の行は全部オーナーに移って論理削除される", async () => {
    let ofA!: Rows
    let ofB!: Rows
    const { devices, groupId } = await encrypted.encrypted(2, async (id, [a, b]) => {
      ofA = await fixture.rows(a.userId, id, "塩")
      ofB = await fixture.rows(b.userId, id, "米")
    })
    const [a, b] = devices
    await runReset(db, a.userId)
    await runReset(db, b.userId)
    await expect(caller(a.userId).deleteGroup({ id: groupId })).rejects.toMatchObject({
      message: "E2EE_GROUP_DELETE_LOSES_DATA",
    })
    await caller(a.userId).deleteGroup({ id: groupId, confirmDataLoss: true })
    for (const rows of [ofA, ofB]) {
      for (const row of [await itemOf(rows.item), await listOf(rows.list), await listItemOf(rows.listItem)]) {
        expect(row).toMatchObject({ userId: a.userId, groupId: null })
        expect(row.deletedAt).not.toBeNull()
      }
    }
  })

  it("持ち主のない行と、すでに論理削除された行も、グループから外れて持ち主が決まる", async () => {
    let ofA!: Rows
    let gone!: Rows
    const deletedAt = new Date("2026-02-01T00:00:00Z")
    const { devices, groupId } = await encrypted.encrypted(1, async (id, [a]) => {
      ofA = await fixture.rows(a.userId, id, "塩")
      gone = await fixture.rows(a.userId, id, "古い")
      await db.update(schema.items).set({ deletedAt }).where(eq(schema.items.id, gone.item))
      await db.update(schema.items).set({ userId: null }).where(eq(schema.items.id, ofA.item))
    })
    const [a] = devices
    await caller(a.userId).deleteGroup({ id: groupId })
    expect(await itemOf(ofA.item)).toMatchObject({ userId: a.userId, groupId: null, deletedAt: null })
    expect(await itemOf(gone.item)).toMatchObject({ userId: a.userId, groupId: null, deletedAt })
  })

  it("切り替え中に鍵待ちのオーナーが消しても、平文の行は残り、解けない行だけが論理削除される", async () => {
    const { devices, groupId, key } = await encrypted.switching(2)
    const [a, b] = devices
    const plain = await fixture.rows(a.userId, groupId, "塩")
    const ofB = await fixture.rows(b.userId, groupId, "米")
    const sealed = await groupValue(key, { table: "items", column: "name", rowId: plain.item }, "卵")
    await db.update(schema.items).set({ name: sealed, memo: null }).where(eq(schema.items.id, plain.item))
    await runReset(db, a.userId)
    await caller(a.userId).deleteGroup({ id: groupId, confirmDataLoss: true })
    // e1.g の名前の行は消える
    expect((await itemOf(plain.item)).deletedAt).not.toBeNull()
    // 平文だけの行は、作った人が鍵を持たないのでオーナーに移り、そのまま読める
    expect(await itemOf(ofB.item)).toMatchObject({ userId: a.userId, groupId: null, name: "米", deletedAt: null })
    expect(await listOf(plain.list)).toMatchObject({ userId: a.userId, name: "塩", deletedAt: null })
    expect((await keySetOf(a.userId)).migratedAt).toBeNull()
  })

  it("作った人が抜けたリストに、鍵を持つ人が足した商品は、リストと一緒にオーナーのものになり、消えない", async () => {
    const { devices, groupId, key } = await encrypted.encrypted(3)
    const [a, b, c] = devices
    await encrypted.openApp(b, key)
    await encrypted.openApp(c, key)
    const listId = crypto.randomUUID()
    const listItemId = crypto.randomUUID()
    await db.insert(schema.shoppingLists).values({
      id: listId, groupId, userId: b.userId,
      name: await groupValue(key, { table: "shopping_lists", column: "name", rowId: listId }, "週末"),
    })
    await db.insert(schema.listItems).values({
      id: listItemId, groupId, userId: c.userId, listId,
      name: await groupValue(key, { table: "list_items", column: "name", rowId: listItemId }, "牛乳"),
    })
    await caller(b.userId).removeMember({ groupId, userId: b.userId })
    await caller(a.userId).deleteGroup({ id: groupId })
    expect(await listOf(listId)).toMatchObject({ userId: a.userId, groupId: null, deletedAt: null })
    expect(await listItemOf(listItemId)).toMatchObject({ userId: a.userId, groupId: null, deletedAt: null })
  })

  it("オーナーが鍵待ちのとき、抜けた人のリストはリストの商品ごと論理削除される", async () => {
    let ofB!: Rows
    const { devices, groupId, key } = await encrypted.encrypted(3, async (id, [, b]) => {
      ofB = await fixture.rows(b.userId, id, "米")
    })
    const [a, b, c] = devices
    await encrypted.openApp(c, key)
    await caller(b.userId).removeMember({ groupId, userId: b.userId })
    await runReset(db, a.userId)
    await caller(a.userId).deleteGroup({ id: groupId, confirmDataLoss: true })
    expect((await listOf(ofB.list)).deletedAt).not.toBeNull()
    expect(await listItemOf(ofB.listItem)).toMatchObject({ userId: a.userId, groupId: null })
    expect((await listItemOf(ofB.listItem)).deletedAt).not.toBeNull()
  })

  it("削除と、鍵を持つメンバーの push が重なっても、消えたグループに行は残らない", async () => {
    for (let i = 0; i < 6; i++) {
      const { devices, groupId, key } = await encrypted.encrypted(2)
      const [a, b] = devices
      await encrypted.openApp(b, key)
      const entityId = crypto.randomUUID()
      const name = await groupValue(key, { table: "items", column: "name", rowId: entityId }, "パン")
      const operation = {
        opId: crypto.randomUUID(), entity: "item" as const, entityId, type: "create" as const,
        patch: { name, groupId }, clientTime: new Date().toISOString(),
      }
      const [deleted, pushed] = await Promise.all([
        caller(a.userId).deleteGroup({ id: groupId }),
        push.push(b.userId, [operation], 4),
      ])
      expect(deleted).toEqual({ success: true })
      expect(await db.select().from(schema.items).where(eq(schema.items.groupId, groupId))).toEqual([])
      const row = await itemOf(entityId)
      if (pushed.results[0].status === "applied") expect(row).toMatchObject({ userId: b.userId, groupId: null })
      else expect(row).toBeUndefined()
    }
  })

  it("二重の削除が重なっても、行の持ち主は変わらない", async () => {
    let ofB!: Rows
    const { devices, groupId, key } = await encrypted.encrypted(2, async (id, [, b]) => {
      ofB = await fixture.rows(b.userId, id, "米")
    })
    const [a, b] = devices
    await encrypted.openApp(b, key)
    await Promise.allSettled([1, 2].map(() => caller(a.userId).deleteGroup({ id: groupId })))
    expect(await itemOf(ofB.item)).toMatchObject({ userId: b.userId, groupId: null, deletedAt: null })
  })

  it("暗号化したグループと関係のない人は、版 3 のまま、平文のグループの参加・同期・退出・削除ができる", async () => {
    const [owner, member] = [await fixture.user(), await fixture.user()]
    const groupId = await fixture.group(owner)
    const { inviteCode } = (await db.select().from(schema.groups).where(eq(schema.groups.id, groupId)))[0]
    await caller(member).joinByInviteCode({ inviteCode })
    await caller(owner).updateGroup({ id: groupId, name: "実家" })
    const entityId = crypto.randomUUID()
    const created = await push.push(
      member,
      [{ opId: crypto.randomUUID(), entity: "item", entityId, type: "create", patch: { name: "パン", groupId }, clientTime: new Date().toISOString() }],
      3
    )
    expect(created.results[0]).toMatchObject({ status: "applied" })
    expect(JSON.stringify(await pull.pull(owner, undefined, 3))).toContain("パン")
    await caller(member).removeMember({ groupId, userId: member })
    // 平文のグループは、確かめなしで消せる
    await caller(owner).deleteGroup({ id: groupId })
    expect(await itemOf(entityId)).toMatchObject({ userId: member, groupId: null, name: "パン", deletedAt: null })
  })

  describe("createGroup（鍵つき）", () => {
    async function creation(device: TestDevice) {
      const key = generateGroupKey(crypto.randomUUID(), 1)
      const { accessHash, self } = await distribution(key, device, [])
      const name = await groupValue(key, { table: "groups", column: "name", rowId: key.groupId }, "家族")
      const encryption = { groupId: key.groupId, identityProof: device.identity.proof, keyId: key.keyId, accessHash, self }
      return { key, input: { name, encryption } }
    }
    const dropGroup = async (id: string) => {
      await db.delete(schema.groups).where(eq(schema.groups.id, id))
      await db.delete(schema.e2eeGroupKeys).where(eq(schema.e2eeGroupKeys.groupId, id))
    }
    const rowsOf = (id: string) => db.select().from(schema.groups).where(eq(schema.groups.id, id))

    it("同じ要求が同時に届いても、どちらも同じグループを返し、メンバーは 1 人", async () => {
      const device = await encrypted.device()
      const { key, input } = await creation(device)
      const results = await Promise.all([1, 2, 3].map(() => caller(device.userId).createGroup(input)))
      expect(results.map((group) => group.id)).toEqual([key.groupId, key.groupId, key.groupId])
      expect(
        await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, key.groupId))
      ).toHaveLength(1)
      await dropGroup(key.groupId)
    })

    it("移行が終わっていない人・本人の値が違う人・別の公開鍵・別の利用者の画面では、グループを残さず断る", async () => {
      const notReady = await encrypted.device("ready")
      const device = await encrypted.device()
      const other = await encrypted.device()
      const first = await creation(notReady)
      await expect(caller(notReady.userId).createGroup(first.input)).rejects.toMatchObject({
        message: "E2EE_GROUP_NOT_READY",
      })
      const { key, input } = await creation(device)
      const { encryption } = input
      const api = caller(device.userId)
      await expect(
        api.createGroup({ ...input, encryption: { ...encryption, identityProof: other.identity.proof } })
      ).rejects.toMatchObject({ message: "E2EE_IDENTITY_PROOF_INVALID" })
      await expect(
        api.createGroup({
          ...input,
          encryption: { ...encryption, self: { ...encryption.self, publicKey: other.identity.publicKey } },
        })
      ).rejects.toMatchObject({ message: "E2EE_IDENTITY_CHANGED" })
      await expect(
        api.createGroup({ ...input, encryption: { ...encryption, expectedUserId: other.userId } })
      ).rejects.toMatchObject({ message: "SESSION_USER_CHANGED" })
      expect(await rowsOf(first.key.groupId)).toEqual([])
      expect(await rowsOf(key.groupId)).toEqual([])
    })
  })
})
