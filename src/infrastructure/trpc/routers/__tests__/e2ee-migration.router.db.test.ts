// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { SYNC_WRITE_LIMITS } from "@/infrastructure/db/syncWriteWindow"
import { hashAuthKey, toBase64Url } from "@/modules/e2ee/domain/crypto"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { createE2eeFixture, e1, type KeyState } from "@/test/e2eeDb"

/**
 * 既存のデータの移行（#299 の 1.8）と、作り直し（1.10）の API を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const notify = vi.hoisted(() => vi.fn(async () => {}))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/notifyUserById", () => ({ notifyUserById: notify }))

const PLAIN = "牛乳"
const DAY = 24 * 60 * 60 * 1000
const AUTH_KEY = toBase64Url(new Uint8Array(32).fill(3))
const WRONG_AUTH_KEY = toBase64Url(new Uint8Array(32).fill(4))

describe.skipIf(!TEST_DB_URL)("e2ee ルーターの移行と作り直し（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let e2eeRouter: typeof import("../e2ee").e2eeRouter
  let push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService.push
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    e2eeRouter = (await import("../e2ee")).e2eeRouter
    const { syncPushService } = await import("@/modules/sync/application/services/SyncPushService")
    push = syncPushService.push.bind(syncPushService)
    fixture = createE2eeFixture(db)
  })

  beforeEach(() => {
    notify.mockClear()
    resetRateLimiters()
  })

  afterAll(async () => {
    await fixture?.cleanup()
  })

  const caller = (userId: string, sessionAgeMs = 0) =>
    e2eeRouter.createCaller({ userId, sessionCreatedAt: new Date(Date.now() - sessionAgeMs) })
  const keySetOf = async (userId: string) =>
    (await db.select().from(schema.e2eeKeySets).where(drizzle.eq(schema.e2eeKeySets.userId, userId)))[0]
  const itemOf = async (id: string) => (await db.select().from(schema.items).where(drizzle.eq(schema.items.id, id)))[0]
  const opsOf = (userId: string) =>
    db.select().from(schema.syncOperations).where(drizzle.eq(schema.syncOperations.userId, userId))
  const pushItem = async (userId: string, patch: Record<string, unknown>, entityId = crypto.randomUUID()) => {
    const type = (await itemOf(entityId)) ? ("update" as const) : ("create" as const)
    const operation = { opId: crypto.randomUUID(), entity: "item" as const, entityId, type, patch }
    return (await push(userId, [{ ...operation, clientTime: new Date().toISOString() }], 3)).results[0]
  }
  /** pendingRows の行を、端末がするように全部 `e1.` にする */
  const encrypted = (rows: Awaited<ReturnType<ReturnType<typeof caller>["pendingRows"]>>["rows"], version = 1) =>
    rows.map(({ table, id, updatedAt, values }) => ({
      table,
      id,
      baseUpdatedAt: updatedAt,
      values: Object.fromEntries(Object.keys(values).map((column) => [column, e1(version)])),
    })) as Parameters<ReturnType<typeof caller>["reencrypt"]>[0]["rows"]

  describe("移行", () => {
    it("平文の個人の行（論理削除を含む）だけを受け取り、暗号化し直して移行済みにできる", async () => {
      const [user, other] = [await fixture.user("encrypting"), await fixture.user("encrypting")]
      const group = await fixture.group(user)
      const mine = await fixture.rows(user, null, PLAIN)
      const inGroup = await fixture.rows(user, group, "グループの牛乳")
      await fixture.rows(other, null, "他人の牛乳")
      await fixture.rows(user, null, e1())
      await db.update(schema.items).set({ deletedAt: new Date() }).where(drizzle.eq(schema.items.id, mine.item))

      const { rows } = await caller(user).pendingRows({})
      expect(rows.map((r) => [r.table, r.id, r.values]).sort()).toEqual(
        [
          ["items", mine.item, { name: PLAIN, memo: PLAIN }],
          ["tags", mine.tag, { name: PLAIN }],
          ["shopping_lists", mine.list, { name: PLAIN }],
          ["list_items", mine.listItem, { name: PLAIN }],
        ].sort()
      )
      expect((await caller(user).pendingRows({ limit: 3 })).rows).toHaveLength(3)

      await expect(caller(user).completeMigration()).rejects.toMatchObject({ message: "E2EE_MIGRATION_INCOMPLETE" })
      expect((await keySetOf(user)).migratedAt).toBeNull()

      expect(await caller(user).reencrypt({ rows: encrypted(rows) })).toEqual({ updated: 4, skipped: 0 })
      expect((await caller(user).pendingRows({})).rows).toEqual([])
      const { migratedAt } = await caller(user).completeMigration()
      expect((await keySetOf(user)).migratedAt).toEqual(migratedAt)
      // もう一度呼んでも、最初の時刻のまま
      expect(await caller(user).completeMigration()).toEqual({ migratedAt })
      expect((await itemOf(inGroup.item)).name).toBe("グループの牛乳")
    })

    it("リストの商品が個人の行かは、自分の group_id や作った人ではなく、親のリストで決める", async () => {
      const [user, other] = [await fixture.user("encrypting"), await fixture.user("encrypting")]
      const group = await fixture.group(other, user)
      const mine = await fixture.rows(user, null, e1())
      const shared = await fixture.rows(other, group, PLAIN)
      const base = { name: PLAIN, userId: user }
      const [inMine, inShared] = [crypto.randomUUID(), crypto.randomUUID()]
      await db.insert(schema.listItems).values([
        { ...base, id: inMine, listId: mine.list, groupId: group },
        { ...base, id: inShared, listId: shared.list, groupId: null },
      ])
      const { rows } = await caller(user).pendingRows({})
      expect(rows.map((r) => r.id)).toEqual([inMine])
      const forged = { ...encrypted(rows)[0], id: inShared }
      expect(await caller(user).reencrypt({ rows: [forged] })).toEqual({ updated: 0, skipped: 1 })
    })

    it("時間の上限を超えたら、暗号化し直した行を全部元に戻し、もう一度送れる", async () => {
      const user = await fixture.user("encrypting")
      const { item } = await fixture.rows(user, null, PLAIN)
      const before = await itemOf(item)
      const { rows } = await caller(user).pendingRows({})
      const sealed = encrypted(rows)
      const { DrizzleKeySetRepository } = await import("@/modules/e2ee/infrastructure/DrizzleKeySetRepository")
      const { MigrationService } = await import("@/modules/e2ee/application/services/MigrationService")

      // 上限を 0 にすると、必ず超える
      const repository = new DrizzleKeySetRepository(db, { ...SYNC_WRITE_LIMITS, totalMs: 0 })
      await expect(new MigrationService({ repository }).reencrypt(user, sealed)).rejects.toThrow("取り消しました")
      expect(await itemOf(item)).toEqual(before)
      expect((await caller(user).pendingRows({})).rows).toHaveLength(rows.length)

      expect(await caller(user).reencrypt({ rows: sealed })).toEqual({ updated: rows.length, skipped: 0 })
    })

    it("読んだ後に書き換えられた行は上書きせず、次の pendingRows にまた出る", async () => {
      const user = await fixture.user("encrypting")
      const { item } = await fixture.rows(user, null, PLAIN)
      const { rows } = await caller(user).pendingRows({})
      expect(await pushItem(user, { name: "豆乳" }, item)).toMatchObject({ status: "applied" })
      expect(await caller(user).reencrypt({ rows: encrypted(rows) })).toEqual({ updated: 3, skipped: 1 })
      expect((await itemOf(item)).name).toBe("豆乳")
      expect((await caller(user).pendingRows({})).rows).toMatchObject([{ id: item, values: { name: "豆乳" } }])
    })

    it("画面の利用者とログイン中の利用者が違えば、前の利用者の鍵で行を書き換えさせない", async () => {
      const [previous, current] = [await fixture.user("encrypting"), await fixture.user("encrypting")]
      const { item } = await fixture.rows(current, null, PLAIN)
      const { rows } = await caller(current).pendingRows({ expectedUserId: current })
      const expected = { expectedUserId: previous }
      const refused = { code: "UNAUTHORIZED", message: "SESSION_USER_CHANGED" }
      await expect(caller(current).startEncryption(expected)).rejects.toMatchObject(refused)
      await expect(caller(current).pendingRows(expected)).rejects.toMatchObject(refused)
      await expect(caller(current).reencrypt({ rows: encrypted(rows), ...expected })).rejects.toMatchObject(refused)
      await expect(caller(current).completeMigration(expected)).rejects.toMatchObject(refused)
      await expect(caller(current).getKeySet(expected)).rejects.toMatchObject(refused)
      await expect(caller(current).requestReset({ confirmation: "削除", ...expected })).rejects.toMatchObject(refused)
      await expect(caller(current).executeReset(expected)).rejects.toMatchObject(refused)
      expect(await itemOf(item)).toMatchObject({ name: PLAIN })
    })

    it("暗号化し直しでは LWW の時刻を変えず、updated_at を進める", async () => {
      const user = await fixture.user("encrypting")
      const { item } = await fixture.rows(user, null, PLAIN)
      const before = await itemOf(item)
      await caller(user).reencrypt({ rows: encrypted((await caller(user).pendingRows({})).rows) })
      const after = await itemOf(item)
      expect(after).toMatchObject({ name: e1(), memo: e1(), fieldModifiedAt: before.fieldModifiedAt })
      expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime())
    })

    it("ほかの利用者の行・グループの行・今の世代でない値・大きすぎる値・すでに e1 の列は書かない", async () => {
      const [user, other] = [await fixture.user("encrypting"), await fixture.user("encrypting")]
      const group = await fixture.group(user)
      const mine = await fixture.rows(user, null, PLAIN)
      await fixture.rows(other, null, PLAIN)
      const theirs = (await caller(other).pendingRows({})).rows
      const { rows } = await caller(user).pendingRows({})
      const item = encrypted(rows).find((r) => r.id === mine.item)!
      const inGroup = await fixture.rows(user, group, PLAIN)
      const [{ at }] = (await db.execute(
        drizzle.sql`SELECT to_char(updated_at, 'YYYY-MM-DD HH24:MI:SS.US') AS at FROM items WHERE id = ${inGroup.item}`
      )) as unknown as { at: string }[]

      const attempts = [
        ...encrypted(theirs),
        { ...item, id: inGroup.item, baseUpdatedAt: at },
        ...encrypted(rows, 2),
        { ...item, values: { name: e1(1, 329) } },
        { ...item, values: { name: PLAIN } },
      ] as typeof theirs extends never ? never : Parameters<ReturnType<typeof caller>["reencrypt"]>[0]["rows"]
      expect(await caller(user).reencrypt({ rows: attempts })).toEqual({ updated: 0, skipped: attempts.length })

      // 同じ行を 2 回入れても 1 回だけ。書いた後の列は、もう平文でないので書けない
      expect(await caller(user).reencrypt({ rows: [item, item] })).toEqual({ updated: 1, skipped: 1 })
      const [{ at: now }] = (await db.execute(
        drizzle.sql`SELECT to_char(updated_at, 'YYYY-MM-DD HH24:MI:SS.US') AS at FROM items WHERE id = ${mine.item}`
      )) as unknown as { at: string }[]
      expect(await caller(user).reencrypt({ rows: [{ ...item, baseUpdatedAt: now }] })).toEqual({ updated: 0, skipped: 1 })
    })

    it("暗号化しない列は入力の検証で断る", async () => {
      const user = await fixture.user("encrypting")
      const row = { table: "items", id: "x", baseUpdatedAt: "x" }
      for (const values of [{ quantity: "2" }, { name: e1(), userId: "x" }, {}]) {
        await expect(caller(user).reencrypt({ rows: [{ ...row, values }] } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
      }
    })

    it.each<[KeyState, string]>([
      ["noKeys", "E2EE_NO_KEYS"],
      ["ready", "E2EE_NOT_STARTED"],
    ])("%s の利用者は、移行の操作を使えない", async (state, message) => {
      const user = await fixture.user(state)
      const rows = [{ table: "tags" as const, id: "x", baseUpdatedAt: "x", values: { name: e1() } }]
      await expect(caller(user).pendingRows({})).rejects.toMatchObject({ message })
      await expect(caller(user).reencrypt({ rows })).rejects.toMatchObject({ message })
      await expect(caller(user).completeMigration()).rejects.toMatchObject({ message })
    })

    it("移行済みになると、本人の古い操作の記録だけが消える", async () => {
      const [user, other] = [await fixture.user("encrypting"), await fixture.user("encrypting")]
      const id = crypto.randomUUID()
      await pushItem(user, { name: PLAIN }, id)
      await pushItem(other, { name: PLAIN })
      await caller(user).reencrypt({ rows: encrypted((await caller(user).pendingRows({})).rows) })
      expect(await opsOf(user)).toHaveLength(1)
      await caller(user).completeMigration()
      expect(await opsOf(user)).toEqual([])
      expect(await opsOf(other)).toHaveLength(1)
    })
  })

  describe("作り直し", () => {
    async function resettable(state: KeyState = "migrated") {
      const user = await fixture.user(state)
      await db
        .update(schema.e2eeKeySets)
        .set({ authKeyHash: await hashAuthKey(AUTH_KEY) })
        .where(drizzle.eq(schema.e2eeKeySets.userId, user))
      const wrap = { userId: user, targetVersion: 1, wrapped: "w1.x" }
      await db.insert(schema.e2eeKeyWraps).values([
        { ...wrap, id: crypto.randomUUID(), kind: "recovery", ref: "recovery", target: "account" },
        { ...wrap, id: crypto.randomUUID(), kind: "account", ref: "account", target: "data" },
      ])
      return user
    }
    const request = (user: string) => caller(user).requestReset({ confirmation: "削除" })
    /** 申し込み・取り消しから days 日たったことにする */
    async function passDays(user: string, days: number) {
      const { resetRequestedAt, resetExecuteAfter, resetCancelledAt } = await keySetOf(user)
      const back = (at: Date | null) => at && new Date(at.getTime() - days * DAY)
      await db
        .update(schema.e2eeKeySets)
        .set({
          resetRequestedAt: back(resetRequestedAt),
          resetExecuteAfter: back(resetExecuteAfter),
          resetCancelledAt: back(resetCancelledAt),
        })
        .where(drizzle.eq(schema.e2eeKeySets.userId, user))
    }
    const activeWraps = async (user: string) =>
      (await db.select().from(schema.e2eeKeyWraps).where(drizzle.eq(schema.e2eeKeyWraps.userId, user))).filter((w) => !w.deletedAt)
    const notices = () => (notify.mock.calls as unknown[][]).map(([, , notice]) => (notice as { kind: string }).kind)

    it("作り直しを申し込んでもすぐには消えず、7 日後の日時と通知のメールが出る", async () => {
      const user = await resettable()
      const { item } = await fixture.rows(user, null, e1())
      const { executeAfter, expiresAt } = await request(user)
      expect(executeAfter.getTime() - Date.now()).toBeGreaterThan(7 * DAY - 60_000)
      expect(expiresAt.getTime() - executeAfter.getTime()).toBe(7 * DAY)
      expect(await caller(user).getKeySet()).toMatchObject({ resetExecuteAfter: executeAfter, resetExpiresAt: expiresAt })
      expect(await itemOf(item)).toBeDefined()
      expect(await activeWraps(user)).toHaveLength(2)
      expect(notify).toHaveBeenCalledExactlyOnceWith(user, expect.any(String), { kind: "e2ee-reset-requested", executeAfter })
    })

    it("確認の文字がない申し込みと、鍵のない利用者の申し込みは断る", async () => {
      const user = await resettable()
      await expect(caller(user).requestReset({ confirmation: "x" } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
      await expect(request(await fixture.user())).rejects.toMatchObject({ message: "E2EE_NO_KEYS" })
      expect((await keySetOf(user)).resetRequestedAt).toBeNull()
    })

    it("申し込みの間の申し込みは期限を延ばさず、メールも送らない", async () => {
      const user = await resettable()
      await request(user)
      await passDays(user, 3)
      const before = await keySetOf(user)
      expect((await request(user)).executeAfter).toEqual(before.resetExecuteAfter)
      expect(await keySetOf(user)).toEqual(before)
      expect(notices()).toEqual(["e2ee-reset-requested"])
    })

    it.each([
      [0, "E2EE_RESET_TOO_EARLY"],
      [6, "E2EE_RESET_TOO_EARLY"],
      [15, "E2EE_RESET_EXPIRED"],
    ])("申し込みから %i 日後の実行は断り、データは変わらない", async (days, message) => {
      const user = await resettable()
      const { item } = await fixture.rows(user, null, e1())
      await request(user)
      await passDays(user, days)
      await expect(caller(user).executeReset()).rejects.toMatchObject({ message })
      expect(await itemOf(item)).toBeDefined()
      expect(await keySetOf(user)).toMatchObject({ generation: 1 })
      expect(await activeWraps(user)).toHaveLength(2)
    })

    it("無効になった申し込みの後は、もう一度申し込める", async () => {
      const user = await resettable()
      await request(user)
      await passDays(user, 15)
      const { executeAfter } = await request(user)
      expect(executeAfter.getTime()).toBeGreaterThan(Date.now())
      expect(notices()).toEqual(["e2ee-reset-requested", "e2ee-reset-requested"])
    })

    it("正しい authKey で取り消せて、その後は実行できず、30 日は申し込めない", async () => {
      const user = await resettable()
      await request(user)
      // 直近のログインでなくても、鍵があれば取り消せる
      await caller(user, DAY).cancelReset({ authKey: AUTH_KEY })
      expect(notices()).toEqual(["e2ee-reset-requested", "e2ee-reset-cancelled"])
      expect(await keySetOf(user)).toMatchObject({ resetRequestedAt: null, resetExecuteAfter: null })
      await passDays(user, 8)
      await expect(caller(user).executeReset()).rejects.toMatchObject({ message: "E2EE_RESET_NOT_REQUESTED" })
      await passDays(user, 2)
      await expect(request(user)).rejects.toMatchObject({ message: "E2EE_RESET_COOLDOWN" })
      expect((await keySetOf(user)).resetRequestedAt).toBeNull()
      await passDays(user, 21)
      await expect(request(user)).resolves.toBeDefined()
    })

    it("authKey がなければ申し込みを取り消せない", async () => {
      const user = await resettable()
      await request(user)
      await expect(caller(user).cancelReset({} as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
      await expect(caller(user).cancelReset({ authKey: WRONG_AUTH_KEY })).rejects.toMatchObject({
        message: "E2EE_AUTH_KEY_INVALID",
      })
      expect((await keySetOf(user)).resetRequestedAt).not.toBeNull()
      expect(notices()).toEqual(["e2ee-reset-requested"])
    })

    it("作り直すと個人のデータだけが消え、グループの行とほかの利用者の行は残る", async () => {
      const [user, other] = [await resettable(), await resettable()]
      const group = await fixture.group(user, other)
      const mine = await fixture.rows(user, null, e1())
      const kept = [
        await fixture.rows(user, group, "自分が作ったグループの牛乳"),
        await fixture.rows(other, group, "ほかの人が作ったグループの牛乳"),
        await fixture.rows(other, null, e1()),
      ]
      // 自分が作った、グループのリストの商品（自分の group_id は NULL）も残る
      const inGroupList = crypto.randomUUID()
      await db.insert(schema.listItems).values({ id: inGroupList, listId: kept[1].list, name: PLAIN, userId: user })
      await pushItem(user, { name: e1() })
      await pushItem(other, { name: e1() })
      await request(user)
      await passDays(user, 7)

      expect(await caller(user).executeReset()).toEqual({ generation: 2 })

      const exists = async (table: "items" | "tags" | "shoppingLists" | "listItems", id: string) => {
        const t = schema[table]
        return (await db.select({ id: t.id }).from(t).where(drizzle.eq(t.id, id))).length === 1
      }
      const present = (ids: typeof mine) =>
        Promise.all([
          exists("items", ids.item),
          exists("tags", ids.tag),
          exists("shoppingLists", ids.list),
          exists("listItems", ids.listItem),
        ])
      expect(await present(mine)).toEqual([false, false, false, false])
      for (const ids of kept) {
        expect(await present(ids)).toEqual([true, true, true, true])
        const links = await db.select().from(schema.itemTags).where(drizzle.eq(schema.itemTags.itemId, ids.item))
        expect(links).toHaveLength(1)
      }
      expect(await exists("listItems", inGroupList)).toBe(true)
      expect(await opsOf(user)).toEqual([])
      expect(await opsOf(other)).toHaveLength(1)
      expect(await activeWraps(user)).toEqual([])
      expect(await activeWraps(other)).toHaveLength(2)
      expect(await keySetOf(user)).toMatchObject({
        generation: 2,
        authKeyHash: null,
        encryptionStartedAt: null,
        migratedAt: null,
        resetRequestedAt: null,
        resetExecuteAfter: null,
      })
      expect(await keySetOf(other)).toMatchObject({ generation: 1, migratedAt: expect.any(Date) })
      expect(notices()).toEqual(["e2ee-reset-requested", "e2ee-reset-executed"])
      // 続けてもう一度は実行できない
      await expect(caller(user).executeReset()).rejects.toMatchObject({ message: "E2EE_RESET_NOT_REQUESTED" })
      // 作り直した後のほかの端末は、古い鍵で書けない
      expect(await pushItem(user, { name: e1(1) })).toMatchObject({ status: "rejected", reason: "E2EE_KEY_OUTDATED" })
    })

    it("10 分を過ぎたセッション・作った時刻の分からないセッションでは申し込みも実行もできない", async () => {
      const user = await resettable()
      const stale = { code: "FORBIDDEN", message: "SESSION_NOT_FRESH" }
      const old = caller(user, 11 * 60 * 1000)
      await expect(old.requestReset({ confirmation: "削除" })).rejects.toMatchObject(stale)
      await expect(e2eeRouter.createCaller({ userId: user }).requestReset({ confirmation: "削除" })).rejects.toMatchObject(stale)
      expect((await keySetOf(user)).resetRequestedAt).toBeNull()
      await request(user)
      await passDays(user, 8)
      await expect(old.executeReset()).rejects.toMatchObject(stale)
      expect((await keySetOf(user)).generation).toBe(1)
    })

    it("申し込みと実行は 1 時間に 20 回までで、取り消しは数えない", async () => {
      const user = await resettable()
      for (let i = 0; i < 20; i++) await request(user)
      await expect(request(user)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
      await expect(caller(user).cancelReset({ authKey: AUTH_KEY })).resolves.toBeUndefined()
    })
  })
})
