// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture, e1, groupE1, rolledBack } from "@/test/e2eeDb"
import { E2eeError } from "../application/services/keySetGuards"
import { hashAuthKey, toBase64Url } from "../domain/crypto"
import type { SyncPushOperation } from "@/shared/schemas/sync"

/**
 * 移行・作り直し・グループの削除（#299）を、本当に同時に流して壊しにいく。
 * アプリの db はテストでは接続が 1 本なので、ここでは接続の多い db に差し替える
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/db/drizzle/client", async () => {
  const postgres = (await import("postgres")).default
  const { drizzle } = await import("drizzle-orm/postgres-js")
  const schema = await import("@/infrastructure/db/drizzle/schema")
  const url = process.env.DB_TEST_URL ?? "postgresql://dummy:dummy@localhost:5432/dummy"
  return { db: drizzle(postgres(url, { max: 12, prepare: false, onnotice: () => {} }), { schema }) }
})
const notify = vi.hoisted(() => vi.fn(async () => {}))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/notifyUserById", () => ({ notifyUserById: notify }))

const DAY = 24 * 60 * 60 * 1000
const PLAIN = "秘密の牛乳"
const AUTH_KEY = toBase64Url(new Uint8Array(32).fill(3))
const ROUNDS = 25

describe.skipIf(!TEST_DB_URL)("E2EE の移行・作り直し・グループ削除の攻撃（実 DB、複数の接続）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let q: typeof import("drizzle-orm")
  let groups: typeof import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository").groupRepository
  let repo: import("../infrastructure/DrizzleKeySetRepository").DrizzleKeySetRepository
  let infra: typeof import("../infrastructure/DrizzleKeySetRepository")
  let Migration: typeof import("../application/services/MigrationService").MigrationService
  let Reset: typeof import("../application/services/KeyResetService").KeyResetService
  let pushService: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  let mergeService: typeof import("@/modules/sync/application/services/DataMergeService").dataMergeService
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    q = await import("drizzle-orm")
    groups = (await import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository")).groupRepository
    infra = await import("../infrastructure/DrizzleKeySetRepository")
    repo = new infra.DrizzleKeySetRepository(db)
    Migration = (await import("../application/services/MigrationService")).MigrationService
    Reset = (await import("../application/services/KeyResetService")).KeyResetService
    pushService = (await import("@/modules/sync/application/services/SyncPushService")).syncPushService
    mergeService = (await import("@/modules/sync/application/services/DataMergeService")).dataMergeService
    fixture = createE2eeFixture(db)
  })

  afterAll(async () => {
    await fixture?.cleanup()
  })

  const keySetOf = async (userId: string) =>
    (await db.select().from(schema.e2eeKeySets).where(q.eq(schema.e2eeKeySets.userId, userId)))[0]

  /** 移行済みの利用者に、平文の個人の行が残っていないこと（破れたら端末は二度と暗号化しない） */
  async function expectNoPlaintextIfMigrated(...userIds: string[]) {
    for (const userId of userIds) {
      const keySet = await keySetOf(userId)
      if (!keySet?.migratedAt) continue
      expect(await repo.findPlaintextRows(userId, 100)).toEqual([])
    }
  }

  /** グループの行を受け取っても、移行済みのままで（開き直さない。#438）、平文の行がないこと */
  async function expectStillMigrated(...userIds: string[]) {
    for (const userId of userIds) expect((await keySetOf(userId)).migratedAt).not.toBeNull()
    await expectNoPlaintextIfMigrated(...userIds)
  }

  const itemOf = async (id: string) => (await db.select().from(schema.items).where(q.eq(schema.items.id, id)))[0]

  const op = (
    entity: SyncPushOperation["entity"],
    type: SyncPushOperation["type"],
    entityId: string,
    patch: Record<string, unknown>
  ): SyncPushOperation => ({ opId: crypto.randomUUID(), entity, type, entityId, patch, clientTime: new Date().toISOString() })
  const push = (userId: string, ...ops: SyncPushOperation[]) => pushService.push(userId, ops, 4)

  /** 失敗があれば、DB のエラーコードを返す（デッドロックは 40P01） */
  function failures(results: PromiseSettledResult<unknown>[]): string[] {
    return results.flatMap((r) => {
      if (r.status === "fulfilled") return []
      const error = r.reason as { code?: string; cause?: { code?: string }; message?: string }
      return [error.cause?.code ?? error.code ?? String(error.message)]
    })
  }

  describe("グループの削除との同時実行", () => {
    it("鍵のあるメンバーの作成・更新・タグ付きの操作と同時に消しても、デッドロックせず、移行済みに平文が残らない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const [owner, member] = [await fixture.user("migrated"), await fixture.user("migrated")]
        const group = await fixture.group(owner, member)
        const name = groupE1(group)
        const rows = await fixture.rows(owner, group, name)
        const newItem = crypto.randomUUID()
        const results = await Promise.allSettled([
          groups.delete(group),
          push(member, op("item", "create", newItem, { name, groupId: group, tagIds: [rows.tag] })),
          push(member, op("item", "create", crypto.randomUUID(), { name: PLAIN, groupId: group })),
          push(member, op("item", "update", rows.item, { name, tagIds: [rows.tag] })),
          push(member, op("listItem", "create", crypto.randomUUID(), { listId: rows.list, name })),
          push(member, op("tag", "delete", rows.tag, {})),
        ])
        expect(failures(results)).toEqual([])
        await expectStillMigrated(owner, member)
        // 先に作れた商品は、鍵を持つ、作った人の個人の行になる
        const created = await itemOf(newItem)
        if (created) expect(created).toMatchObject({ userId: member, groupId: null })
        // 消えたグループを指す行は残らない
        for (const table of [schema.items, schema.tags, schema.shoppingLists, schema.listItems]) {
          expect(await db.select().from(table).where(q.eq(table.groupId, group))).toEqual([])
        }
      }
    })

    it("鍵のないメンバーの操作と同時に消しても、デッドロックしない", async () => {
      const seen: string[] = []
      for (let i = 0; i < ROUNDS; i++) {
        const [owner, member] = [await fixture.user("migrated"), await fixture.user()]
        const group = await fixture.group(owner, member)
        const name = groupE1(group)
        const rows = await fixture.rows(owner, group, name)
        const results = await Promise.allSettled([
          groups.delete(group),
          push(member, op("item", "update", rows.item, { name, tagIds: [rows.tag] })),
          push(member, op("item", "create", crypto.randomUUID(), { name, groupId: group, tagIds: [rows.tag] })),
          push(member, op("listItem", "create", crypto.randomUUID(), { listId: rows.list, name })),
          push(member, op("list", "delete", rows.list, {})),
        ])
        expect(results[0].status).toBe("fulfilled")
        seen.push(...failures(results))
        await expectStillMigrated(owner)
      }
      // 削除と並ぶので、消えた直後のグループへの作成も外部キー違反（500）にならず、forbidden で断られる
      expect(seen).toEqual([])
    })

    it("鍵のないメンバーの書き込みが終わるまで、グループの削除は待つ（待たないと、消えたグループの行が残りうる）", async () => {
      const [owner, member] = [await fixture.user("migrated"), await fixture.user()]
      const group = await fixture.group(owner, member)
      const name = groupE1(group)
      const { list } = await fixture.rows(owner, group, name)
      const listItem = crypto.randomUUID()
      let deleting: Promise<void> | undefined
      let deleted = false
      await db.transaction(async (tx) => {
        expect(await infra.lockKeySetForWrite(tx, member)).toBeNull()
        deleting = groups.delete(group).then(() => void (deleted = true))
        await waitUntilBlocked(deleting)
        expect(deleted).toBe(false)
        await tx.insert(schema.listItems).values({ id: listItem, listId: list, groupId: group, userId: member, name })
      })
      await deleting
      // 書き込みの後に消えたので、その行も、リストの持ち主の個人の行になる
      const [row] = await db.select().from(schema.listItems).where(q.eq(schema.listItems.id, listItem))
      expect(row).toMatchObject({ userId: owner, groupId: null, name })
      await expectStillMigrated(owner)
    })

    it("メンバーが重なるグループを同時に消しても、どちらも消え、デッドロックしない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const users = [await fixture.user("migrated"), await fixture.user(), await fixture.user("migrated")]
        const [a, b] = [await fixture.group(...users), await fixture.group(...[...users].reverse())]
        const c = await fixture.group(users[1], users[2])
        for (const [n, group] of [a, b, c].entries()) await fixture.rows(users[n], group, groupE1(group))
        const { item } = await fixture.rows(users[2], a, groupE1(a))
        const results = await Promise.allSettled([groups.delete(a), groups.delete(b), groups.delete(c), groups.delete(a)])
        expect(failures(results)).toEqual([])
        expect(await db.select().from(schema.groups).where(q.inArray(schema.groups.id, [a, b, c]))).toEqual([])
        expect(await itemOf(item)).toMatchObject({ userId: users[2], groupId: null, deletedAt: null })
        await expectStillMigrated(users[0], users[2])
      }
    })

    it("移行済みの判定と同時に消しても、止まらず、どちらも終わる", async () => {
      const migration = new Migration({ repository: repo })
      for (let i = 0; i < ROUNDS; i++) {
        const user = await fixture.user("encrypting")
        const group = await fixture.group(user)
        const { item } = await fixture.rows(user, group, groupE1(group))
        const results = await Promise.allSettled([groups.delete(group), migration.complete(user)])
        expect(failures(results)).toEqual([])
        expect(await itemOf(item)).toMatchObject({ userId: user, groupId: null, deletedAt: null })
        await expectStillMigrated(user)
      }
    })

    it("メンバーを読んだ後に加わった人の行があっても、取り直して、鍵を持つオーナーが預かる", async () => {
      const [owner, late] = [await fixture.user("migrated"), await fixture.user("migrated")]
      const group = await fixture.group(owner)
      await fixture.rows(owner, group, groupE1(group))
      let release = () => {}
      const held = new Promise<void>((resolve) => (release = resolve))
      let started = () => {}
      const locked = new Promise<void>((resolve) => (started = resolve))
      const holder = db.transaction(async (tx) => {
        await infra.lockKeySet(tx, owner)
        started()
        await held
      })
      await locked
      let settled = false
      const deleting = groups.delete(group).finally(() => (settled = true))
      await waitUntilBlocked(deleting)
      expect(settled).toBe(false)
      await db.insert(schema.groupMembers).values({ id: crypto.randomUUID(), groupId: group, userId: late, role: "member" })
      const lateRows = await fixture.rows(late, group, groupE1(group))
      release()
      await Promise.all([holder, deleting])
      expect(await itemOf(lateRows.item)).toMatchObject({ userId: owner, groupId: null, deletedAt: null })
      await expectStillMigrated(owner, late)
    })

    it.each([
      ["行があれば", true],
      ["行がまだなくても", false],
    ])("後から加わった人の%s、その人のロックも取ってから消す", async (_name, withRows) => {
      const [owner, late] = [await fixture.user("migrated"), await fixture.user()]
      const group = await fixture.group(owner)
      await fixture.rows(owner, group, groupE1(group))
      /** ロックを取ったまま止めておくトランザクション。戻り値を呼ぶと放す */
      async function hold(lock: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>) {
        let release = () => {}
        const held = new Promise<void>((resolve) => (release = resolve))
        let started = () => {}
        const locked = new Promise<void>((resolve) => (started = resolve))
        const done = db.transaction(async (tx) => {
          await lock(tx)
          started()
          await held
        })
        await locked
        return () => {
          release()
          return done
        }
      }
      const releaseOwner = await hold((tx) => infra.lockKeySet(tx, owner))
      // 後から加わる人の、移行済みの判定が持つロック
      const releaseLate = await hold((tx) =>
        tx.execute(q.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`e2ee-keyless-write:${late}`}, 0))`)
      )
      let settled = false
      const deleting = groups.delete(group).finally(() => (settled = true))
      await waitUntilBlocked(deleting)
      await db.insert(schema.groupMembers).values({ id: crypto.randomUUID(), groupId: group, userId: late, role: "member" })
      if (withRows) await fixture.rows(late, group, groupE1(group))
      await releaseOwner()
      // 持ち主のロックは放したので、待つ相手は後から加わった人のロックだけ
      await waitUntilBlocked(deleting)
      expect(settled).toBe(false)
      await releaseLate()
      await deleting
      expect(await db.select().from(schema.groups).where(q.eq(schema.groups.id, group))).toEqual([])
    })
  })

  describe("merge と移行済みの判定", () => {
    it("同時に流しても、移行済みに平文が残らない", async () => {
      const migration = new Migration({ repository: repo })
      for (let i = 0; i < ROUNDS; i++) {
        const user = await fixture.user("encrypting")
        const list = crypto.randomUUID()
        const createdAt = new Date()
        const data = {
          tags: [{ id: crypto.randomUUID(), name: PLAIN, createdAt }],
          items: [{ id: crypto.randomUUID(), name: PLAIN, quantity: 1, tagIds: [], createdAt }],
          lists: [{ id: list, name: PLAIN, status: "in_progress" as const, createdAt }],
          listItems: [
            { id: crypto.randomUUID(), listId: list, name: PLAIN, quantity: 1, tagIds: [], checked: false, createdAt },
          ],
          history: [{ id: crypto.randomUUID(), listId: list, location: PLAIN, purchasedAt: createdAt }],
        }
        const [merged, completed] = await Promise.allSettled([
          mergeService.merge(user, data, undefined, 3),
          migration.complete(user),
        ])
        expect(merged.status).toBe("fulfilled")
        if (completed.status === "rejected") expect(completed.reason).toMatchObject({ code: "E2EE_MIGRATION_INCOMPLETE" })
        await expectNoPlaintextIfMigrated(user)
      }
    })
  })

  async function resettable(now = new Date()) {
    const user = await fixture.user("migrated")
    await db
      .update(schema.e2eeKeySets)
      .set({ authKeyHash: await hashAuthKey(AUTH_KEY) })
      .where(q.eq(schema.e2eeKeySets.userId, user))
    const at = (offset: number) => new Reset({ repository: repo, now: () => new Date(now.getTime() + offset) })
    return { user, at }
  }

  describe("作り直しの同時実行", () => {
    it("実行を同時に 5 回送っても、成功は 1 回で、世代は 1 つだけ上がる", async () => {
      const { user, at } = await resettable()
      await at(0).request(user)
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => at(7 * DAY).execute(user)))
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
      for (const r of results)
        if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "E2EE_RESET_NOT_REQUESTED" })
      expect((await keySetOf(user)).generation).toBe(2)
    })

    it("取り消しと実行が同時に届いたら、どちらか片方だけが成功する", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { user, at } = await resettable()
        await at(0).request(user)
        const { item } = await fixture.rows(user, null, e1())
        const [cancelled, executed] = await Promise.allSettled([
          at(7 * DAY).cancel(user, { authKey: AUTH_KEY }),
          at(7 * DAY).execute(user),
        ])
        expect([cancelled.status, executed.status].filter((s) => s === "fulfilled")).toHaveLength(1)
        const left = await db.select().from(schema.items).where(q.eq(schema.items.id, item))
        expect(left).toHaveLength(cancelled.status === "fulfilled" ? 1 : 0)
      }
    })

    it("実行と同時に古い鍵の端末が書いても、前の世代の値は残らず、デッドロックしない", async () => {
      const migration = new Migration({ repository: repo })
      for (let i = 0; i < ROUNDS; i++) {
        const { user, at } = await resettable()
        await at(0).request(user)
        const rows = await fixture.rows(user, null, e1())
        const group = await fixture.group(user)
        const shared = await fixture.rows(user, group, groupE1(group))
        const results = await Promise.allSettled([
          at(7 * DAY).execute(user),
          push(user, op("item", "create", crypto.randomUUID(), { name: e1(1) })),
          push(user, op("listItem", "create", crypto.randomUUID(), { listId: rows.list, name: e1(1) })),
          push(user, op("item", "update", rows.item, { name: e1(1) })),
          migration.complete(user).catch((error: unknown) => {
            // 作り直した後、は起きてよい。デッドロックなどの DB のエラーは見逃さない
            if (!(error instanceof E2eeError)) throw error
          }),
          // 作り直しが先なら、オーナーは鍵を持たない
          groups.delete(group, { confirmDataLoss: true }),
        ])
        expect(failures(results)).toEqual([])
        const personal = await db
          .select()
          .from(schema.items)
          .where(q.and(q.eq(schema.items.userId, user), q.isNull(schema.items.groupId)))
        // 残ってよいのは、作り直しの後にグループを消して、読めないので論理削除した行だけ
        for (const row of personal) expect(row).toMatchObject({ id: shared.item, deletedAt: expect.any(Date) })
        expect((await keySetOf(user)).migratedAt).toBeNull()
      }
    })
  })

  describe("作り直しで消す範囲", () => {
    it("脱退したグループの行と、ほかの人の個人のリストの商品は残り、論理削除した個人の行は消える", async () => {
      const { user, at } = await resettable()
      const other = await fixture.user("migrated")
      const leftGroup = await fixture.group(other, user)
      const inLeft = await fixture.rows(user, leftGroup, groupE1(leftGroup))
      await db
        .delete(schema.groupMembers)
        .where(q.and(q.eq(schema.groupMembers.groupId, leftGroup), q.eq(schema.groupMembers.userId, user)))
      const theirs = await fixture.rows(other, null, e1())
      const inTheirList = crypto.randomUUID()
      await db.insert(schema.listItems).values({ id: inTheirList, listId: theirs.list, name: e1(), userId: user })
      const deleted = await fixture.rows(user, null, e1())
      for (const table of [schema.items, schema.tags, schema.shoppingLists, schema.listItems]) {
        await db.update(table).set({ deletedAt: new Date() }).where(q.eq(table.userId, user))
      }

      await at(0).request(user)
      await at(7 * DAY).execute(user)

      const count = async (table: typeof schema.items | typeof schema.listItems | typeof schema.shoppingLists | typeof schema.tags, id: string) =>
        (await db.select({ id: table.id }).from(table).where(q.eq(table.id, id))).length
      const tables = [
        [schema.items, "item"],
        [schema.tags, "tag"],
        [schema.shoppingLists, "list"],
        [schema.listItems, "listItem"],
      ] as const
      for (const [table, key] of tables) {
        expect(await count(table, deleted[key])).toBe(0)
        expect(await count(table, inLeft[key])).toBe(1)
        expect(await count(table, theirs[key])).toBe(1)
      }
      expect(await count(schema.listItems, inTheirList)).toBe(1)

      // 作り直した後に脱退済みのグループが消えると、その行は、鍵を持つオーナーの個人の行になる
      await groups.delete(leftGroup)
      expect(await itemOf(inLeft.item)).toMatchObject({ userId: other, groupId: null })
      await expectStillMigrated(other)
    })
  })

  describe("期限の境界", () => {
    it("ちょうど 7 日から実行でき、ちょうど 14 日で無効になる", async () => {
      const { user, at } = await resettable()
      await at(0).request(user)
      await expect(at(7 * DAY - 1).execute(user)).rejects.toMatchObject({ code: "E2EE_RESET_TOO_EARLY" })
      await expect(at(14 * DAY).execute(user)).rejects.toMatchObject({ code: "E2EE_RESET_EXPIRED" })
      await expect(at(14 * DAY).cancel(user, { authKey: AUTH_KEY })).rejects.toMatchObject({ code: "E2EE_RESET_EXPIRED" })
      expect(await at(14 * DAY - 1).request(user)).toMatchObject({ created: false })
      await expect(at(14 * DAY - 1).execute(user)).resolves.toEqual({ generation: 2 })

      const next = await resettable()
      await next.at(0).request(next.user)
      await expect(next.at(7 * DAY).execute(next.user)).resolves.toEqual({ generation: 2 })

      const expired = await resettable()
      await expired.at(0).request(expired.user)
      expect(await expired.at(14 * DAY).request(expired.user)).toMatchObject({ created: true })
    })

    it("取り消しから、ちょうど 30 日で申し込める", async () => {
      const { user, at } = await resettable()
      await at(0).request(user)
      await at(0).cancel(user, { authKey: AUTH_KEY })
      await expect(at(30 * DAY - 1).request(user)).rejects.toMatchObject({ code: "E2EE_RESET_COOLDOWN" })
      expect(await at(30 * DAY).request(user)).toMatchObject({ created: true })
    })

    it("包みは、ちょうど 30 日では消さず、1 ミリ秒過ぎたら消す", async () => {
      const user = await fixture.user("ready")
      // 掃除は全員の包みが対象なので、ほかのテストの包みに触れない昔の時刻で、ほかから見えないトランザクションの中で確かめる
      const deletedAt = new Date("2000-01-01T00:00:00Z")
      const id = crypto.randomUUID()
      await rolledBack(db, async (tx) => {
        await tx.insert(schema.e2eeKeyWraps).values({
          id, userId: user, kind: "passkey", ref: "r", target: "account", targetVersion: 1, wrapped: "w1.x", deletedAt,
        })
        const left = async () => (await tx.select().from(schema.e2eeKeyWraps).where(q.eq(schema.e2eeKeyWraps.id, id))).length
        await infra.purgeDeletedWraps(tx, new Date(deletedAt.getTime() + 30 * DAY))
        expect(await left()).toBe(1)
        await infra.purgeDeletedWraps(tx, new Date(deletedAt.getTime() + 30 * DAY + 1))
        expect(await left()).toBe(0)
      })
    })
  })

  describe("鍵のない利用者と e1 に似た平文", () => {
    it("版 3 の同期は平文のまま通り、記録に patch が残り、世代は null", async () => {
      const user = await fixture.user()
      const id = crypto.randomUUID()
      const names = ["E1.p1.x", " e1.メモ", "e1", "e10.5倍"]
      const out = await pushService.push(user, [
        op("item", "create", id, { name: PLAIN }),
        ...names.map((name) => op("item", "update", id, { name })),
      ], 3)
      expect(out.results.map((r) => r.status)).toEqual(["applied", "applied", "applied", "applied", "applied"])
      expect(out.e2eeGeneration).toBeNull()
      const logged = await db.select().from(schema.syncOperations).where(q.eq(schema.syncOperations.userId, user))
      expect(logged.map((o) => JSON.parse(o.payload).patch.name).sort()).toEqual([PLAIN, ...names].sort())
    })

    it("形の正しい e1 は鍵がなければ断り、形の崩れた e1. は検証で断る", async () => {
      const user = await fixture.user()
      const out = await push(
        user,
        op("item", "create", crypto.randomUUID(), { name: e1() }),
        op("item", "create", crypto.randomUUID(), { name: "e1.メモ" })
      )
      expect(out.results).toMatchObject([
        { status: "rejected", reason: "E2EE_NO_KEYS" },
        { status: "rejected", reason: "invalid_patch" },
      ])
    })

    it("DB に前からある e1. で始まる平文は、移行の対象になり、移行を終えられる", async () => {
      const user = await fixture.user("encrypting")
      await db.insert(schema.tags).values({ id: crypto.randomUUID(), name: "e1.p1.short", userId: user })
      await db.insert(schema.tags).values({ id: crypto.randomUUID(), name: "", userId: user })
      const migration = new Migration({ repository: repo })
      const { rows } = await migration.pendingRows(user, 100)
      expect(rows.map((r) => r.values.name).sort()).toEqual(["", "e1.p1.short"])
      await expect(migration.complete(user)).rejects.toMatchObject({ code: "E2EE_MIGRATION_INCOMPLETE" })
      const encrypted = rows.map((r) => ({ table: "tags" as const, id: r.id, baseUpdatedAt: r.updatedAt, values: { name: e1() } }))
      expect(await migration.reencrypt(user, encrypted)).toEqual({ updated: 2, skipped: 0 })
      await expect(migration.complete(user)).resolves.toBeDefined()
    })
  })

  describe("エラーとログに値を出さない", () => {
    it("断る応答にも console にも、名前と authKey が出ない", async () => {
      const { e2eeRouter } = await import("@/infrastructure/trpc/routers/e2ee")
      const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation(() => {})
      )
      try {
        const { user } = await resettable()
        await fixture.rows(user, null, PLAIN)
        const caller = e2eeRouter.createCaller({ userId: user, sessionCreatedAt: new Date() })
        const wrong = toBase64Url(new Uint8Array(32).fill(9))
        const long = `${AUTH_KEY}AAAA`
        const attempts = await Promise.allSettled([
          caller.cancelReset({ authKey: wrong }),
          caller.cancelReset({ authKey: long }),
          caller.cancelReset({ authKey: AUTH_KEY }),
          caller.executeReset(),
          caller.reencrypt({ rows: [{ table: "items", id: "x", baseUpdatedAt: "x", values: { name: PLAIN }, memo: PLAIN }] } as never),
          caller.reencrypt({ rows: [{ table: PLAIN, id: "x", baseUpdatedAt: "x", values: { name: PLAIN } }] } as never),
          caller.requestReset({ confirmation: PLAIN } as never),
        ])
        const messages = attempts.map((r) => (r.status === "rejected" ? `${r.reason.message}` : "")).join("\n")
        for (const secret of [PLAIN, wrong, AUTH_KEY]) {
          expect(messages).not.toContain(secret)
          expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(secret)
          expect(JSON.stringify(notify.mock.calls)).not.toContain(secret)
        }
        expect(attempts.every((r) => r.status === "rejected")).toBe(true)
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
    })
  })
})
