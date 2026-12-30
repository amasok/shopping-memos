// @vitest-environment node
import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { generateGroupKey } from "@/modules/e2ee/domain/crypto"
import { findPlaintextRows } from "@/modules/e2ee/infrastructure/personalRows"
import { createE2eeFixture, e1 } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { distribution, groupValue, runReset } from "@/test/groupKeyDevice"

/**
 * 暗号化したグループの作成・名前の変更・退出・削除（#300 の 1.6・1.7）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("暗号化したグループの操作（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let router: typeof import("@/infrastructure/trpc/routers/identity").identityRouter
  let push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    router = (await import("@/infrastructure/trpc/routers/identity")).identityRouter
    push = (await import("@/modules/sync/application/services/SyncPushService")).syncPushService
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
  })

  beforeEach(() => resetRateLimiters())
  afterAll(async () => {
    await fixture?.cleanup()
  })

  const caller = (userId: string) => router.createCaller({ userId, clientIp: "203.0.113.9" } as never)
  const groupOf = async (id: string) => (await db.select().from(schema.groups).where(eq(schema.groups.id, id)))[0]
  const membersOf = async (groupId: string) =>
    (await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, groupId))).map((m) => m.userId)
  const itemOf = async (id: string) => (await db.select().from(schema.items).where(eq(schema.items.id, id)))[0]
  const listItemOf = async (id: string) =>
    (await db.select().from(schema.listItems).where(eq(schema.listItems.id, id)))[0]
  const keySetOf = async (userId: string) =>
    (await db.select().from(schema.e2eeKeySets).where(eq(schema.e2eeKeySets.userId, userId)))[0]
  const wrapsOf = (userId: string) =>
    db.select().from(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.userId, userId))

  describe("createGroup", () => {
    async function newGroup() {
      const device = await encrypted.device()
      const key = generateGroupKey(crypto.randomUUID(), 1)
      const { accessHash, self } = await distribution(key, device, [])
      const name = await groupValue(key, { table: "groups", column: "name", rowId: key.groupId }, "家族")
      const encryption = { groupId: key.groupId, identityProof: device.identity.proof, keyId: key.keyId, accessHash, self }
      return { device, key, input: { name, encryption } }
    }
    const dropGroup = async (id: string) => {
      await db.delete(schema.groups).where(eq(schema.groups.id, id))
      await db.delete(schema.e2eeGroupKeys).where(eq(schema.e2eeGroupKeys.groupId, id))
    }

    it("鍵を付けると、最初から切り替え済みのグループができ、送り直しても 1 つのまま", async () => {
      const { device, key, input } = await newGroup()
      const created = await caller(device.userId).createGroup(input)
      expect(created).toMatchObject({ id: key.groupId, name: input.name })
      expect(await caller(device.userId).createGroup(input)).toMatchObject({ id: key.groupId })
      expect(await groupOf(key.groupId)).toMatchObject({
        currentKeyId: key.keyId,
        encryptionStartedAt: expect.any(Date),
        migratedAt: expect.any(Date),
      })
      expect(await membersOf(key.groupId)).toEqual([device.userId])
      expect((await keySetOf(device.userId)).groupEncryptedAt).not.toBeNull()
      await dropGroup(key.groupId)
    })

    // Scenario: 鍵の付いていない作成は断られる
    it("鍵の付いていない作成は断られ、グループもメンバーもできない（#438）", async () => {
      const { device } = await newGroup()
      await expect(caller(device.userId).createGroup({ name: "家族" } as never)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      })
      const joined = await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.userId, device.userId))
      expect(joined).toEqual([])
    })

    it("途中で失敗したら、オーナーだけのグループもメンバーも残さない（#73）", async () => {
      const { device, key, input } = await newGroup()
      const { proof: identityProof } = (await encrypted.device()).identity
      await expect(
        caller(device.userId).createGroup({ ...input, encryption: { ...input.encryption, identityProof } })
      ).rejects.toMatchObject({ message: "E2EE_IDENTITY_PROOF_INVALID" })
      expect(await groupOf(key.groupId)).toBeUndefined()
      expect(await membersOf(key.groupId)).toEqual([])
    })

    it("ほかの人のグループの ID・自分の平文のグループの ID では、何も変えずに断る", async () => {
      const { device, input } = await newGroup()
      const other = await fixture.group(await fixture.user())
      const mine = await fixture.group(device.userId)
      for (const groupId of [other, mine]) {
        await expect(
          caller(device.userId).createGroup({ ...input, encryption: { ...input.encryption, groupId } })
        ).rejects.toMatchObject({ message: "E2EE_GROUP_KEY_EXISTS" })
        expect(await groupOf(groupId)).toMatchObject({ name: "家族", encryptionStartedAt: null })
      }
    })
  })

  it("切り替え済みのグループの名前は、今の鍵の値だけに変えられる", async () => {
    const { devices, groupId, key } = await encrypted.encrypted(1)
    const [a] = devices
    const before = (await groupOf(groupId)).name
    await expect(caller(a.userId).updateGroup({ id: groupId, name: "実家" })).rejects.toMatchObject({
      message: "E2EE_PLAINTEXT_REJECTED",
    })
    const other = generateGroupKey(groupId, 1)
    const cell = { table: "groups", column: "name", rowId: groupId } as const
    await expect(
      caller(a.userId).updateGroup({ id: groupId, name: await groupValue(other, cell, "実家") })
    ).rejects.toMatchObject({ message: "E2EE_GROUP_KEY_OUTDATED" })
    expect((await groupOf(groupId)).name).toBe(before)
    const name = await groupValue(key, cell, "実家")
    expect(await caller(a.userId).updateGroup({ id: groupId, name })).toMatchObject({ name })
  })

  // Scenario: 古いアプリからコードを送っても参加できない
  it("古いアプリから使えるはずのコードを送っても、どのグループにも参加できず、使えないコードと同じ文で断られる（#438）", async () => {
    const joiner = await fixture.user()
    const unknown = await caller(joiner).joinByInviteCode({ inviteCode: "ZZZZZZZZ" }).catch((error) => error)
    expect(unknown).toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("招待コードが無効か") })
    const plain = await fixture.group(await fixture.user())
    const [switching, migrated] = [await encrypted.switching(1), await encrypted.encrypted(1)]
    for (const groupId of [plain, switching.groupId, migrated.groupId]) {
      // 前の版が作ったグループには、コードと期限が残っている
      const inviteCode = groupId.slice(0, 8).toUpperCase()
      await db.execute(
        sql`UPDATE groups SET invite_code = ${inviteCode}, invite_code_expires_at = now() + interval '7 days' WHERE id = ${groupId}`
      )
      const refused = await caller(joiner).joinByInviteCode({ inviteCode }).catch((error) => error)
      expect([refused.code, refused.message]).toEqual([unknown.code, unknown.message])
      expect(await membersOf(groupId)).not.toContain(joiner)
    }
  })

  describe("removeMember", () => {
    it("鍵待ちのオーナーでも外せる。外すとすぐ包みが消え、入れ替えを待つ", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(3)
      const [a, b, c] = devices
      await encrypted.openApp(c, key)
      await runReset(db, a.userId)
      await caller(a.userId).removeMember({ groupId, userId: b.userId })
      expect(await membersOf(groupId)).not.toContain(b.userId)
      expect(await wrapsOf(b.userId)).toEqual([])
      expect((await groupOf(groupId)).rotationNeededAt).not.toBeNull()
    })

    it("鍵を持つ最後の人は、ほかにメンバーがいる間、抜けることも外すこともできない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(3)
      const [a, b, c] = devices
      await encrypted.openApp(b, key)
      await runReset(db, a.userId)
      // C は受け取っただけで、まだ開いていない
      const last = { code: "PRECONDITION_FAILED", message: "E2EE_GROUP_LAST_KEY_HOLDER" }
      await expect(caller(b.userId).removeMember({ groupId, userId: b.userId })).rejects.toMatchObject(last)
      await expect(caller(a.userId).removeMember({ groupId, userId: b.userId })).rejects.toMatchObject(last)
      expect(await membersOf(groupId)).toContain(b.userId)
      expect((await groupOf(groupId)).rotationNeededAt).toBeNull()
      await encrypted.openApp(c, key)
      await caller(b.userId).removeMember({ groupId, userId: b.userId })
      expect(await membersOf(groupId)).not.toContain(b.userId)
    })

    it("メンバーでない人を外しても、入れ替えは始まらない", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      await caller(devices[0].userId).removeMember({ groupId, userId: await fixture.user() })
      expect((await groupOf(groupId)).rotationNeededAt).toBeNull()
    })

    it("平文のグループでは、今までどおり外すだけ", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const groupId = await fixture.group(owner, member)
      await caller(member).removeMember({ groupId, userId: member })
      expect(await membersOf(groupId)).toEqual([owner])
      expect((await groupOf(groupId)).rotationNeededAt).toBeNull()
    })
  })

  describe("deleteGroup", () => {
    type Rows = Awaited<ReturnType<typeof fixture.rows>>

    /** A がオーナーで、A と B の行がある切り替え済みのグループ */
    async function groupWithRows() {
      let ofA!: Rows
      let ofB!: Rows
      const group = await encrypted.encrypted(2, async (id, [a, b]) => {
        ofA = await fixture.rows(a.userId, id, "塩")
        ofB = await fixture.rows(b.userId, id, "米")
      })
      const [a, b] = group.devices
      return { ...group, a, b, ofA, ofB }
    }

    it("作った人が鍵を持つなら、その人のものになり、e1.g のまま残って移行済みのまま", async () => {
      const { groupId, key, a, b, ofA, ofB } = await groupWithRows()
      await encrypted.openApp(b, key)
      await caller(a.userId).deleteGroup({ id: groupId })
      expect(await itemOf(ofA.item)).toMatchObject({ userId: a.userId, groupId: null, deletedAt: null })
      const rice = await itemOf(ofB.item)
      expect(rice).toMatchObject({ userId: b.userId, groupId: null, name: expect.stringContaining(`e1.g${key.keyId}`) })
      expect(await listItemOf(ofB.listItem)).toMatchObject({ userId: b.userId, groupId: null, deletedAt: null })
      // 包みは残り、消えた後も受け取れる。移行は開き直さない
      expect((await encrypted.identities.listMyWraps(b.userId)).groups.map((g) => g.groupId)).toContain(groupId)
      expect((await keySetOf(b.userId)).migratedAt).not.toBeNull()
      expect(await findPlaintextRows(db, b.userId, 10)).toEqual([])
    })

    it("受け取る人が決まった後の持ち主で比べて、持ち主の違うタグとの結び付きだけを外す（#330）", async () => {
      const link = (rows: { ofA: Rows; ofB: Rows }) =>
        db.insert(schema.itemTags).values([
          { itemId: rows.ofA.item, tagId: rows.ofB.tag },
          { itemId: rows.ofB.item, tagId: rows.ofA.tag },
        ])
      const tagIdsOf = async (itemId: string) =>
        (await db.select().from(schema.itemTags).where(eq(schema.itemTags.itemId, itemId))).map((row) => row.tagId).sort()

      const split = await groupWithRows()
      await encrypted.openApp(split.b, split.key)
      await link(split)
      await caller(split.a.userId).deleteGroup({ id: split.groupId })
      expect(await tagIdsOf(split.ofA.item)).toEqual([split.ofA.tag])
      expect(await tagIdsOf(split.ofB.item)).toEqual([split.ofB.tag])

      // B の行もオーナーのものになるので、どの結び付きも残る
      const merged = await groupWithRows()
      await link(merged)
      await caller(merged.a.userId).deleteGroup({ id: merged.groupId })
      const both = [merged.ofA.tag, merged.ofB.tag].sort()
      expect(await tagIdsOf(merged.ofA.item)).toEqual(both)
      expect(await tagIdsOf(merged.ofB.item)).toEqual(both)
    })

    it("消えたグループの行の名前を変えると、個人の鍵の値になる", async () => {
      const { groupId, a, ofA } = await groupWithRows()
      await caller(a.userId).deleteGroup({ id: groupId })
      const { results } = await push.push(
        a.userId,
        [{ opId: crypto.randomUUID(), entity: "item", entityId: ofA.item, type: "update", patch: { name: e1() }, clientTime: new Date().toISOString() }],
        4
      )
      expect(results[0]).toMatchObject({ status: "applied" })
      expect((await itemOf(ofA.item)).name).toBe(e1())
    })

    it("まだアプリを開いていない人・抜けた人の作った行は、オーナーのものになる", async () => {
      const unopened = await groupWithRows()
      await caller(unopened.a.userId).deleteGroup({ id: unopened.groupId })
      expect(await itemOf(unopened.ofB.item)).toMatchObject({ userId: unopened.a.userId, groupId: null, deletedAt: null })
      expect(await listItemOf(unopened.ofB.listItem)).toMatchObject({ userId: unopened.a.userId })

      const left = await groupWithRows()
      await encrypted.openApp(left.b, left.key)
      await caller(left.b.userId).removeMember({ groupId: left.groupId, userId: left.b.userId })
      await caller(left.a.userId).deleteGroup({ id: left.groupId })
      expect(await itemOf(left.ofB.item)).toMatchObject({ userId: left.a.userId, groupId: null, deletedAt: null })
    })

    it("鍵待ちのオーナーは、確かめるまで消せない。確かめると B の行は残り、ほかの行は消える", async () => {
      const { groupId, key, a, b, ofA, ofB } = await groupWithRows()
      await encrypted.openApp(b, key)
      await runReset(db, a.userId)
      await expect(caller(a.userId).deleteGroup({ id: groupId })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "E2EE_GROUP_DELETE_LOSES_DATA",
      })
      expect(await itemOf(ofA.item)).toMatchObject({ groupId, deletedAt: null })
      await caller(a.userId).deleteGroup({ id: groupId, confirmDataLoss: true })
      expect(await groupOf(groupId)).toBeUndefined()
      expect((await itemOf(ofA.item)).deletedAt).not.toBeNull()
      expect((await listItemOf(ofA.listItem)).deletedAt).not.toBeNull()
      expect(await itemOf(ofB.item)).toMatchObject({ userId: b.userId, deletedAt: null })
      expect(await listItemOf(ofB.listItem)).toMatchObject({ userId: b.userId, deletedAt: null })
    })

    it("切り替え中に消すと、平文の行を受け取った人だけが移行をもう一度行い、操作の記録に平文は残らない", async () => {
      let salt!: Rows
      const { devices, groupId, key } = await encrypted.switching(2, async (id, [a]) => {
        salt = await fixture.rows(a.userId, id, "塩")
      })
      const [a, b] = devices
      await encrypted.openApp(b, key)
      await db.insert(schema.syncOperations).values({
        id: crypto.randomUUID(), userId: b.userId, entity: "item", entityId: salt.item, operation: "update",
        payload: JSON.stringify({ patch: { name: "塩" } }),
      })
      await caller(a.userId).deleteGroup({ id: groupId })
      expect(await itemOf(salt.item)).toMatchObject({ userId: a.userId, groupId: null, name: "塩" })
      expect((await keySetOf(a.userId)).migratedAt).toBeNull()
      expect((await keySetOf(b.userId)).migratedAt).not.toBeNull()
      expect(await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.entityId, salt.item))).toEqual([])
    })
  })

  it("暗号化したグループにいた人が、消えたグループへ続けて送った平文のリストと商品は、操作の記録に残らない", async () => {
    const { devices, groupId } = await encrypted.encrypted(2)
    const [a, b] = devices
    // 作り直しの後など、個人のデータはまだ移行済みでない
    await db.update(schema.e2eeKeySets).set({ migratedAt: null }).where(eq(schema.e2eeKeySets.userId, b.userId))
    await caller(a.userId).removeMember({ groupId, userId: b.userId })
    const listId = crypto.randomUUID()
    const base = { type: "create" as const, clientTime: new Date().toISOString() }
    const { results } = await push.push(
      b.userId,
      [
        { ...base, opId: crypto.randomUUID(), entity: "list", entityId: listId, patch: { name: "秘密の買い物", groupId } },
        { ...base, opId: crypto.randomUUID(), entity: "listItem", entityId: crypto.randomUUID(), patch: { name: "秘密の薬", listId } },
      ],
      4
    )
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"])
    const logged = await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, b.userId))
    expect(logged).toHaveLength(2)
    expect(JSON.stringify(logged)).not.toContain("秘密")
  })
})
