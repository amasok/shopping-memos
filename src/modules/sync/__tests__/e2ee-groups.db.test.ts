// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { SyncPushOperation } from "@/shared/schemas/sync"
import { createE2eeFixture, e1g } from "@/test/e2eeDb"

/**
 * グループの同期の受け付け（#300 の 1.5。#438）と、pull で返すグループの状態を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const PLAIN = "牛乳"
const DAY = 24 * 60 * 60 * 1000
const EMPTY = { items: [], tags: [], lists: [], listItems: [], history: [] }

describe.skipIf(!TEST_DB_URL)("暗号化したグループの同期（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let pushService: typeof import("../application/services/SyncPushService").syncPushService
  let pullService: typeof import("../application/services/SyncPullService").syncPullService
  let mergeService: typeof import("../application/services/DataMergeService").dataMergeService
  let ClientTooOldError: typeof import("../application/e2eeRules").ClientTooOldError
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    pushService = (await import("../application/services/SyncPushService")).syncPushService
    pullService = (await import("../application/services/SyncPullService")).syncPullService
    mergeService = (await import("../application/services/DataMergeService")).dataMergeService
    ClientTooOldError = (await import("../application/e2eeRules")).ClientTooOldError
    fixture = createE2eeFixture(db)
  })

  afterAll(async () => {
    await fixture?.cleanup()
  })

  const newKeyId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 16)
  const op = (over: Partial<SyncPushOperation> & Pick<SyncPushOperation, "entity" | "type">): SyncPushOperation => ({
    opId: crypto.randomUUID(),
    entityId: crypto.randomUUID(),
    clientTime: new Date().toISOString(),
    ...over,
  })
  const push1 = async (userId: string, operation: SyncPushOperation, version = 4) =>
    (await pushService.push(userId, [operation], version)).results[0]
  const itemRow = async (id: string) => (await db.select().from(schema.items).where(eq(schema.items.id, id)))[0]
  const logOf = async (opId: string) =>
    (await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.id, opId)))[0].payload

  /** 版 1 の鍵で書かれた行のある、切り替えの始まったグループ */
  async function encryptedGroup(state: "switching" | "encrypted" = "encrypted") {
    const [user, member] = [await fixture.user("migrated"), await fixture.user("migrated")]
    const groupId = await fixture.plainGroup(user, member)
    const keyId = newKeyId()
    const rows = await fixture.rows(user, groupId, e1g(keyId))
    const now = new Date()
    await db.insert(schema.e2eeGroupKeys).values({ id: keyId, groupId, version: 1, accessHash: "h", createdBy: user })
    await db
      .update(schema.groups)
      .set({ currentKeyId: keyId, encryptionStartedAt: now, migratedAt: state === "encrypted" ? now : null })
      .where(eq(schema.groups.id, groupId))
    return { user, member, groupId, keyId, rows }
  }

  async function rotate(groupId: string) {
    const keyId = newKeyId()
    await db.insert(schema.e2eeGroupKeys).values({ id: keyId, groupId, version: 2, accessHash: "h" })
    await db.update(schema.groups).set({ currentKeyId: keyId }).where(eq(schema.groups.id, groupId))
    return keyId
  }

  describe("push", () => {
    it("切り替え済みのグループに平文は書けず、行は変わらず、記録にも残らない", async () => {
      const { user, groupId, keyId, rows } = await encryptedGroup()
      const listId = rows.list
      const operations = [
        op({ entity: "item", type: "update", entityId: rows.item, patch: { name: PLAIN } }),
        op({ entity: "item", type: "update", entityId: rows.item, patch: { memo: PLAIN } }),
        op({ entity: "item", type: "create", patch: { name: PLAIN, groupId } }),
        op({ entity: "tag", type: "create", patch: { name: PLAIN, groupId } }),
        op({ entity: "list", type: "create", patch: { name: PLAIN, groupId } }),
        op({ entity: "listItem", type: "create", patch: { name: PLAIN, listId } }),
        op({ entity: "list", type: "update", entityId: listId, patch: { name: PLAIN } }),
        op({ entity: "list", type: "finishShopping", entityId: listId, patch: { location: PLAIN, itemIds: [], checkedEntryIds: [] } }),
      ]
      for (const operation of operations) {
        expect(await push1(user, operation)).toMatchObject({ status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" })
        expect(await logOf(operation.opId)).not.toContain(PLAIN)
      }
      expect(await itemRow(rows.item)).toMatchObject({ name: e1g(keyId), memo: e1g(keyId) })
      expect(await db.select().from(schema.items).where(eq(schema.items.groupId, groupId))).toHaveLength(1)
    })

    it("今の鍵の値は書け、前の鍵の値は断られる", async () => {
      const { member, groupId, keyId, rows } = await encryptedGroup()
      const create = op({ entity: "item", type: "create", patch: { name: e1g(keyId), groupId } })
      expect(await push1(member, create)).toMatchObject({ status: "applied" })
      const next = await rotate(groupId)
      const update = (name: string) => op({ entity: "item", type: "update", entityId: rows.item, patch: { name } })
      expect(await push1(member, update(e1g(keyId)))).toMatchObject({
        status: "rejected",
        reason: "E2EE_GROUP_KEY_OUTDATED",
      })
      expect((await itemRow(rows.item)).name).toBe(e1g(keyId))
      expect(await push1(member, update(e1g(next)))).toMatchObject({ status: "applied" })
      expect((await itemRow(rows.item)).name).toBe(e1g(next))
    })

    // Scenario: グループに平文は書けない。前の版が残した切り替え中のグループにも、平文は増えない
    it("切り替え中のグループにも、平文は書けず、今の鍵の値は書ける。記録に中身は残らない（#438）", async () => {
      const { user, groupId, keyId } = await encryptedGroup("switching")
      for (const [name, expected] of [
        [PLAIN, { status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" }],
        [e1g(keyId), { status: "applied" }],
      ] as const) {
        const create = op({ entity: "item", type: "create", patch: { name, groupId } })
        expect(await push1(user, create)).toMatchObject(expected)
        expect(await logOf(create.opId)).not.toContain(name)
      }
    })

    // Scenario: グループに平文は書けない
    it.each(["noKeys", "ready", "encrypting", "migrated"] as const)(
      "DB に直接入れた平文のグループにも、%s の利用者は平文を書けず、操作の記録に中身が残らない（#438）",
      async (state) => {
        const user = await fixture.user(state)
        const groupId = await fixture.plainGroup(user)
        const rows = await fixture.rows(user, groupId, "元の値")
        const created = crypto.randomUUID()
        const operations = [
          op({ entity: "item", type: "create", entityId: created, patch: { name: PLAIN, groupId } }),
          // 断られた作成に続く更新。行がないので、グループのものかは分からない
          op({ entity: "item", type: "update", entityId: created, patch: { memo: PLAIN } }),
          op({ entity: "item", type: "update", entityId: rows.item, patch: { name: PLAIN } }),
          op({ entity: "tag", type: "create", patch: { name: PLAIN, groupId } }),
          op({ entity: "tag", type: "update", entityId: rows.tag, patch: { name: PLAIN } }),
          op({ entity: "list", type: "create", patch: { name: PLAIN, groupId } }),
          op({ entity: "list", type: "update", entityId: rows.list, patch: { location: PLAIN } }),
          op({ entity: "listItem", type: "create", patch: { name: PLAIN, listId: rows.list } }),
          op({ entity: "listItem", type: "update", entityId: rows.listItem, patch: { memo: PLAIN } }),
          op({ entity: "list", type: "finishShopping", entityId: rows.list, patch: { location: PLAIN, itemIds: [], checkedEntryIds: [] } }),
        ]
        const { results } = await pushService.push(user, operations, 4)
        expect(results.map(({ status }) => status)).toEqual(operations.map(() => "rejected"))
        expect(results[0].reason).toBe("E2EE_PLAINTEXT_REJECTED")
        const logs = await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, user))
        expect(logs).toHaveLength(operations.length)
        expect(JSON.stringify(logs)).not.toContain(PLAIN)
        for (const table of [schema.items, schema.tags, schema.shoppingLists, schema.listItems]) {
          const saved = await db.select().from(table).where(eq(table.groupId, groupId))
          expect(saved).toHaveLength(1)
          expect(JSON.stringify(saved)).not.toContain(PLAIN)
        }
      }
    )

    it("鍵の入れ替えを待っている間は、値のない操作（削除・チェック）も断る。個人の行には書ける", async () => {
      const { user, groupId, keyId, rows } = await encryptedGroup()
      await db.update(schema.groups).set({ rotationNeededAt: new Date() }).where(eq(schema.groups.id, groupId))
      for (const operation of [
        op({ entity: "item", type: "create", patch: { name: e1g(keyId), groupId } }),
        op({ entity: "item", type: "delete", entityId: rows.item }),
        op({ entity: "listItem", type: "update", entityId: rows.listItem, patch: { checked: true } }),
      ]) {
        expect(await push1(user, operation)).toMatchObject({ status: "rejected", reason: "E2EE_GROUP_KEY_OUTDATED" })
      }
      expect((await itemRow(rows.item)).deletedAt).toBeNull()
      const personal = op({ entity: "item", type: "create", patch: { name: `e1.p1.${"A".repeat(54)}` } })
      expect(await push1(user, personal)).toMatchObject({ status: "applied" })
    })

    it("メンバーでない人には、グループが暗号化されているかどうかがわからない", async () => {
      const encrypted = await encryptedGroup()
      const outsider = await fixture.user()
      const plainGroup = await fixture.plainGroup(encrypted.user)
      const plainRows = await fixture.rows(encrypted.user, plainGroup, PLAIN)
      const results = []
      for (const [groupId, item] of [
        [encrypted.groupId, encrypted.rows.item],
        [plainGroup, plainRows.item],
      ]) {
        // 版 3 でも CLIENT_TOO_OLD にしない（あるグループだとわかるため）
        results.push([
          await push1(outsider, op({ entity: "item", type: "update", entityId: item, patch: { name: PLAIN } }), 3),
          await push1(outsider, op({ entity: "item", type: "create", patch: { name: PLAIN, groupId } }), 3),
        ])
      }
      const outcomes = results.map((pair) => pair.map(({ status, reason }) => ({ status, reason })))
      expect(outcomes[0]).toEqual(outcomes[1])
      expect(outcomes[0].every(({ status }) => status === "rejected")).toBe(true)
    })
  })

  describe("古いアプリ", () => {
    it("切り替えの始まったグループのメンバーの、版 3 の同期は CLIENT_TOO_OLD で断る", async () => {
      for (const state of ["switching", "encrypted"] as const) {
        const { user, rows } = await encryptedGroup(state)
        await expect(pullService.pull(user, undefined, 3)).rejects.toThrow(ClientTooOldError)
        const update = op({ entity: "item", type: "update", entityId: rows.item, patch: { name: PLAIN } })
        await expect(pushService.push(user, [update], 3)).rejects.toThrow(ClientTooOldError)
        const entry = { id: crypto.randomUUID(), listId: rows.list, name: PLAIN, quantity: 1, tagIds: [], checked: false, createdAt: new Date() }
        await expect(mergeService.merge(user, { ...EMPTY, listItems: [entry] }, undefined, 3)).rejects.toThrow(ClientTooOldError)
        await expect(pullService.pull(user, undefined, 4)).resolves.toBeDefined()
      }
    })

    it("暗号化したグループに一度でも入った人は、抜けた後も版 3 では断る", async () => {
      const user = await fixture.user("migrated")
      await db.update(schema.e2eeKeySets).set({ groupEncryptedAt: new Date() }).where(eq(schema.e2eeKeySets.userId, user))
      await expect(pullService.pull(user, undefined, 3)).rejects.toThrow(ClientTooOldError)
      await expect(pushService.push(user, [], 3)).rejects.toThrow(ClientTooOldError)
      await expect(pushService.push(user, [], 4)).resolves.toBeDefined()
    })

    // Scenario: 古いアプリは更新に進む。どのグループの状態でも、メンバーの版 3 は断る
    it("DB に直接入れた平文のグループのメンバーも、版 3 では断り、何も書かない。版 4 は状態を受け取れる（#438）", async () => {
      const user = await fixture.user()
      const groupId = await fixture.plainGroup(user)
      const rows = await fixture.rows(user, groupId, "元の値")
      const create = op({ entity: "item", type: "create", patch: { name: PLAIN, groupId } })
      await expect(push1(user, create, 3)).rejects.toThrow(ClientTooOldError)
      await expect(pullService.pull(user, undefined, 3)).rejects.toThrow(ClientTooOldError)
      expect(await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, user))).toEqual([])
      const page = await pullService.pull(user, undefined, 4)
      expect(page.changes.items.map((item) => item.id)).toEqual([rows.item])
      expect(page.groupStates).toEqual([
        { id: groupId, state: "plain", currentKeyId: null, rotationNeeded: false, approvableRequests: 0 },
      ])
    })
  })

  describe("merge", () => {
    it("暗号化したグループのリストに、平文の商品を取り込まない。今の鍵の値は取り込む", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      const { user, keyId, rows } = await encryptedGroup()
      const row = (name: string) => ({
        id: crypto.randomUUID(), listId: rows.list, name, quantity: 1, tagIds: [], checked: false, createdAt: new Date(),
      })
      const [plain, sealed] = [row(PLAIN), row(e1g(keyId))]
      const result = await mergeService.merge(user, { ...EMPTY, listItems: [plain, sealed] }, undefined, 4)
      expect(result.failedCount).toBe(1)
      const saved = await db.select().from(schema.listItems).where(eq(schema.listItems.listId, rows.list))
      expect(saved.map((r) => r.id).sort()).toEqual([rows.listItem, sealed.id].sort())
      const logs = await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, user))
      expect(JSON.stringify(logs)).not.toContain(PLAIN)
      vi.restoreAllMocks()
    })
  })

  describe("pull の groupStates", () => {
    it("グループの状態・今の鍵・入れ替えの印を、入っているグループの分だけ返す", async () => {
      const { user, member, groupId, keyId } = await encryptedGroup("switching")
      await encryptedGroup()
      const states = async (userId: string) => (await pullService.pull(userId, undefined, 4)).groupStates
      const expected = { id: groupId, state: "switching", currentKeyId: keyId, rotationNeeded: false, approvableRequests: 0 }
      expect(await states(user)).toEqual([expected])
      await db
        .update(schema.groups)
        .set({ migratedAt: new Date(), rotationNeededAt: new Date() })
        .where(eq(schema.groups.id, groupId))
      expect(await states(member)).toEqual([{ ...expected, state: "encrypted", rotationNeeded: true }])
      await db.delete(schema.groupMembers).where(eq(schema.groupMembers.userId, member))
      expect((await states(member)) ?? []).toEqual([])
    })

    it("承認できる申し込みだけを、承認できる人にだけ数える", async () => {
      const { user: owner, member, groupId, keyId } = await encryptedGroup()
      const waiting = await fixture.user("migrated")
      const [invited, expired, notInvited] = [await fixture.user(), await fixture.user(), await fixture.user()]
      await db.insert(schema.groupMembers).values({ id: crypto.randomUUID(), groupId, userId: waiting, role: "member" })
      const wrap = { keyId, sealed: null, selfWrapped: "w1.x", memberProof: "p" }
      await db.insert(schema.e2eeGroupKeyWraps).values([
        { ...wrap, userId: owner },
        { ...wrap, userId: member },
      ])
      const emailHashOf = async (id: string) =>
        (await db.select().from(schema.users).where(eq(schema.users.id, id)))[0].emailHash!
      for (const [id, days] of [[invited, 1], [expired, -1]] as const) {
        const emailHash = await emailHashOf(id)
        await db.insert(schema.groupEmailInvites).values({
          id: crypto.randomUUID(), groupId, email: `${id}@example.com`, emailHash, createdBy: owner,
          expiresAt: new Date(Date.now() + days * DAY),
        })
      }
      const request = (userId: string, kind: "join" | "rekey", daysAgo = 0) => ({
        groupId, userId, kind, publicKey: "k", requestedAt: new Date(Date.now() - daysAgo * DAY),
      })
      await db
        .insert(schema.groupJoinRequests)
        .values([request(invited, "join"), request(expired, "join"), request(notInvited, "join"), request(waiting, "rekey")])
      const count = async (userId: string) =>
        (await pullService.pull(userId, undefined, 4)).groupStates?.[0].approvableRequests
      expect(await count(owner)).toBe(2) // 招待した人の参加と、渡し直し
      expect(await count(member)).toBe(1) // 渡し直しだけ
      expect(await count(waiting)).toBe(0) // 鍵を持たない
      await db
        .update(schema.groupJoinRequests)
        .set({ requestedAt: new Date(Date.now() - 8 * DAY) })
        .where(eq(schema.groupJoinRequests.userId, waiting))
      expect(await count(member)).toBe(0)
    })
  })
})
