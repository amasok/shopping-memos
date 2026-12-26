// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture, e1, e1g, type KeyState } from "@/test/e2eeDb"
import {
  notifyDormantUsers,
  purgeDormantUsers,
  readDormantStatus,
  type DormantRunOptions,
} from "../application/dormantPurge"
import { DAY_MS } from "../domain/dormantPolicy"
import { lockKeySetForWrite } from "../infrastructure/DrizzleKeySetRepository"

/**
 * 移行しない利用者の個人のデータを、知らせてから期限で消す（#299 の段階 6。design-dormant.md）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const PLAIN = "牛乳"
const CONFIG = { days: 180, startsAt: new Date("2026-01-01T00:00:00+09:00") }
/** 最後に使った日時。fixture の行の updated_at（2026-01-01）より後 */
const USED = new Date("2026-02-01T00:00:00Z")
const day = (n: number) => new Date(USED.getTime() + n * DAY_MS)

describe.skipIf(!TEST_DB_URL)("期限で消す（実 DB、複数の接続）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let fixture: ReturnType<typeof createE2eeFixture>
  const send = vi.fn<(email: string, purgeAfter: Date) => Promise<void>>()
  const countSent = vi.fn(async () => {})
  const log = vi.spyOn(console, "error")

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
  })
  beforeEach(() => {
    fixture = createE2eeFixture(db)
    send.mockReset().mockResolvedValue(undefined)
    countSent.mockClear()
    log.mockReset()
  })
  afterEach(() => fixture.cleanup())
  afterAll(() => client?.end())

  const run = (now: Date, options: Partial<DormantRunOptions> = {}) => ({ config: CONFIG, now: () => now, ...options })
  const notify = (now: Date, options?: Partial<DormantRunOptions>) =>
    notifyDormantUsers(db, { send, countSent }, run(now, options))
  const purge = (now: Date, options?: Partial<DormantRunOptions>) => purgeDormantUsers(db, run(now, options))
  const status = (now: Date) => readDormantStatus(db, { config: CONFIG, now: () => now })
  const emailOf = (userId: string) => `${userId}@example.com`

  /** USED から使っていない利用者 */
  async function dormant(state: KeyState = "noKeys", lastSeenAt = USED): Promise<string> {
    const user = await fixture.user(state)
    await db.update(schema.users).set({ lastSeenAt }).where(drizzle.eq(schema.users.id, user))
    return user
  }
  /** 知らせを 2 回とも受け、day(180) に消せるようになる利用者 */
  async function notified(state: KeyState = "noKeys"): Promise<{ user: string; rows: Rows }> {
    const user = await dormant(state)
    const rows = await fixture.rows(user, null, PLAIN)
    await addNotices(user)
    return { user, rows }
  }
  const addNotices = (userId: string) =>
    db.insert(schema.dormantPurgeNotices).values([
      { userId, kind: "30d", sentAt: day(150) },
      { userId, kind: "7d", sentAt: day(173) },
    ])
  const noticesOf = async (userId: string) =>
    (
      await db
        .select()
        .from(schema.dormantPurgeNotices)
        .where(drizzle.eq(schema.dormantPurgeNotices.userId, userId))
        .orderBy(schema.dormantPurgeNotices.kind)
    ).map(({ kind, sentAt }) => [kind, sentAt])
  const addOperation = (userId: string, entityId: string) =>
    db.insert(schema.syncOperations).values({
      id: crypto.randomUUID(),
      userId,
      entity: "item",
      entityId,
      operation: "create",
      payload: JSON.stringify({ name: PLAIN }),
    })
  const operationsOf = (userId: string) => db.$count(schema.syncOperations, drizzle.eq(schema.syncOperations.userId, userId))
  const addSession = (userId: string, updatedAt: Date) =>
    db.insert(schema.authSessions).values({
      id: crypto.randomUUID(),
      token: crypto.randomUUID(),
      userId,
      expiresAt: day(1000),
      createdAt: USED,
      updatedAt,
    })

  type Rows = Awaited<ReturnType<ReturnType<typeof createE2eeFixture>["rows"]>>
  /** 残っている行（item・tag・list・listItem・itemTag） */
  async function left(rows: Rows): Promise<string[]> {
    const counts = {
      item: await db.$count(schema.items, drizzle.eq(schema.items.id, rows.item)),
      tag: await db.$count(schema.tags, drizzle.eq(schema.tags.id, rows.tag)),
      list: await db.$count(schema.shoppingLists, drizzle.eq(schema.shoppingLists.id, rows.list)),
      listItem: await db.$count(schema.listItems, drizzle.eq(schema.listItems.id, rows.listItem)),
      itemTag: await db.$count(schema.itemTags, drizzle.eq(schema.itemTags.itemId, rows.item)),
    }
    return Object.entries(counts).flatMap(([name, n]) => (n > 0 ? [name] : []))
  }
  const ALL = ["item", "tag", "list", "listItem", "itemTag"]

  // Scenario: 期限を過ぎた移行していない利用者の個人のデータが消える
  it("2 回知らせて期限を過ぎたら、個人の行と操作の記録だけが消え、応答は件数だけ", async () => {
    const user = await dormant()
    const other = await dormant("noKeys", day(100))
    const group = await fixture.group(user)
    const personal = await fixture.rows(user, null, PLAIN)
    const shared = await fixture.rows(user, group, PLAIN)
    const others = await fixture.rows(other, null, PLAIN)
    for (const id of [user, other]) await addOperation(id, personal.item)

    expect(await notify(day(149))).toEqual({ enabled: true, processed: 0, failed: 0, more: false })
    await notify(day(150))
    await notify(day(173))
    expect(send.mock.calls).toEqual([
      [emailOf(user), day(180)],
      [emailOf(user), day(180)],
    ])
    expect(await noticesOf(user)).toEqual([
      ["30d", day(150)],
      ["7d", day(173)],
    ])

    await purge(new Date(day(180).getTime() - 1))
    expect(await left(personal)).toEqual(ALL)
    expect(await purge(day(180))).toEqual({ enabled: true, processed: 1, failed: 0, more: false })
    expect(await left(personal)).toEqual([])
    expect(await operationsOf(user)).toBe(0)
    expect(await left(shared)).toEqual(ALL)
    expect(await left(others)).toEqual(ALL)
    expect(await operationsOf(other)).toBe(1)
    expect(await db.$count(schema.users, drizzle.eq(schema.users.id, user))).toBe(1)
    expect(await noticesOf(user)).toEqual([])
    expect(await purge(day(180))).toMatchObject({ processed: 0 })
  })

  // Scenario: グループが消えて平文の行ができた移行済みの人の e1 の行は残る
  // Scenario: 暗号化した値が混ざった行と、それを含むリストは残る
  it.each(["ready", "encrypting"] as const)("鍵の組（%s）と包みと、暗号化した値を含む行は残り、平文だけの行が消える", async (state) => {
    const { user, rows: plain } = await notified(state)
    await db.insert(schema.e2eeKeyWraps).values({
      id: crypto.randomUUID(),
      userId: user,
      kind: "recovery",
      ref: "",
      target: "account",
      targetVersion: 1,
      wrapped: "w",
    })
    const encrypted = await fixture.rows(user, null, e1())
    const fromGroup = await fixture.rows(user, null, e1g())
    // 商品は名前だけが暗号化され、メモが平文。平文のリストの中に、暗号化した商品がある
    const mixed = await fixture.rows(user, null, PLAIN)
    await db.update(schema.items).set({ name: e1(), updatedAt: USED }).where(drizzle.eq(schema.items.id, mixed.item))
    await db.update(schema.listItems).set({ name: e1(), updatedAt: USED }).where(drizzle.eq(schema.listItems.id, mixed.listItem))

    expect(await purge(day(180))).toMatchObject({ processed: 1, failed: 0 })
    expect(await left(plain)).toEqual([])
    expect(await left(encrypted)).toEqual(ALL)
    expect(await left(fromGroup)).toEqual(ALL)
    expect(await left(mixed)).toEqual(["item", "list", "listItem"])
    expect(await db.$count(schema.e2eeKeySets, drizzle.eq(schema.e2eeKeySets.userId, user))).toBe(1)
    expect(await db.$count(schema.e2eeKeyWraps, drizzle.eq(schema.e2eeKeyWraps.userId, user))).toBe(1)
    // 残した行だけでは、もう対象にならない
    expect(await status(day(500))).toMatchObject({ overdue: 0 })
  })

  it("暗号化したリストの中の平文の商品は、その行だけが消える", async () => {
    const { user } = await notified("encrypting")
    const rows = await fixture.rows(user, null, e1())
    await db.update(schema.listItems).set({ name: PLAIN, updatedAt: USED }).where(drizzle.eq(schema.listItems.id, rows.listItem))
    await purge(day(180))
    expect(await left(rows)).toEqual(["item", "tag", "list", "itemTag"])
  })

  // Scenario: 知らせが遅れても知らせてから 30 日は消さない
  it("期限の 5 日前に初めて知らせたら、期限の日には 7 日前の知らせも削除もせず、知らせから 30 日で消す", async () => {
    const user = await dormant()
    const rows = await fixture.rows(user, null, PLAIN)
    await notify(day(175))
    expect(send).toHaveBeenLastCalledWith(emailOf(user), day(205))
    await notify(day(180))
    await purge(day(180))
    expect(send).toHaveBeenCalledTimes(1)
    await notify(day(198))
    expect(send).toHaveBeenLastCalledWith(emailOf(user), day(205))
    await purge(day(204))
    expect(await left(rows)).toEqual(ALL)
    expect(await purge(day(205))).toMatchObject({ processed: 1 })
  })

  // Scenario: 移行済みの利用者は消さない
  // Scenario: 個人のデータがグループだけの利用者は対象にならない
  it("移行済みの人・グループの平文だけを持つ人・個人の行がすべて暗号化された人は、知らせも削除もしない", async () => {
    const { rows: migrated } = await notified("migrated")
    const member = await dormant()
    const shared = await fixture.rows(member, await fixture.group(member), PLAIN)
    const done = await dormant("ready")
    const encrypted = await fixture.rows(done, null, e1())
    for (const user of [member, done]) await addNotices(user)

    expect(await notify(day(400))).toMatchObject({ processed: 0 })
    expect(await purge(day(400))).toMatchObject({ processed: 0, failed: 0 })
    expect(send).not.toHaveBeenCalled()
    for (const rows of [migrated, shared, encrypted]) expect(await left(rows)).toEqual(ALL)
  })

  // Scenario: 知らせを 2 回送っていない利用者は消さない
  // Scenario: 知らせの記録とログにメールアドレスを残さない
  it("送れなかった知らせは記録せず、消さない。ほかの人には送り、ログにだれのことかを出さない", async () => {
    const failing = await dormant()
    const rows = await fixture.rows(failing, null, PLAIN)
    const other = await dormant()
    await fixture.rows(other, null, PLAIN)
    await notify(day(150))
    send.mockImplementation(async (email) => {
      if (email === emailOf(failing)) throw new Error("メールの送信に失敗しました（HTTP 500）")
    })
    expect(await notify(day(173))).toEqual({ enabled: true, processed: 1, failed: 1, more: false })
    expect(await noticesOf(failing)).toEqual([["30d", day(150)]])
    expect(await purge(day(400))).toMatchObject({ processed: 1 })
    expect(await left(rows)).toEqual(ALL)

    const logged = JSON.stringify(log.mock.calls)
    expect(logged).toContain("HTTP 500")
    for (const secret of [failing, other, "example.com", PLAIN]) expect(logged).not.toContain(secret)
    // 送ったことだけを、コミットの後に数える
    expect(countSent).toHaveBeenCalledTimes(3)
  })

  // Scenario: 直前にログインした利用者は消さない
  it("対象を選んだ後、削除の前にログインした人は消さない", async () => {
    const { user, rows } = await notified()
    let purging!: ReturnType<typeof purge>
    await db.transaction(async (tx) => {
      await tx.update(schema.users).set({ lastSeenAt: day(180) }).where(drizzle.eq(schema.users.id, user))
      purging = purge(day(180))
      await waitUntilBlocked(purging)
    })
    expect(await purging).toMatchObject({ processed: 0, failed: 0 })
    expect(await left(rows)).toEqual(ALL)
  })

  it.each([
    ["鍵の準備", (tx: Tx, user: string) => tx.insert(schema.e2eeKeySets).values({ userId: user, generation: 1, authKeyHash: "h" })],
    ["セッションの追加", (tx: Tx, user: string) => tx.insert(schema.authSessions).values({
      id: crypto.randomUUID(), token: crypto.randomUUID(), userId: user, expiresAt: day(1000), updatedAt: day(180),
    })],
  ])("削除の前に%sが割り込んだら消さない", async (_label, intrude) => {
    const { user, rows } = await notified()
    let purging!: ReturnType<typeof purge>
    await db.transaction(async (tx) => {
      await intrude(tx, user)
      purging = purge(day(180))
      await waitUntilBlocked(purging)
    })
    expect(await purging).toMatchObject({ processed: 0, failed: 0 })
    expect(await left(rows)).toEqual(ALL)
  })

  // 行に触る前に待たせ、書き込みを止めるロック（lockOutWrites）だけで待つことも確かめる
  it.each(["noKeys", "encrypting"] as const)("削除の前に同期の書き込みが割り込んだら、足した行も前の行も消さない（%s）", async (state) => {
    const { user, rows } = await notified(state)
    const added = crypto.randomUUID()
    let purging!: ReturnType<typeof purge>
    await db.transaction(async (tx) => {
      await lockKeySetForWrite(tx, user)
      purging = purge(day(180))
      await waitUntilBlocked(purging)
      await tx.insert(schema.items).values({ id: added, userId: user, name: "卵", updatedAt: day(180) })
    })
    expect(await purging).toMatchObject({ processed: 0, failed: 0 })
    expect(await left(rows)).toEqual(ALL)
    expect(await db.$count(schema.items, drizzle.eq(schema.items.id, added))).toBe(1)
  })

  it("削除の前に移行が進んだら、暗号化された行を残す", async () => {
    const { user, rows } = await notified("encrypting")
    let purging!: ReturnType<typeof purge>
    await db.transaction(async (tx) => {
      await lockKeySetForWrite(tx, user)
      purging = purge(day(180))
      await waitUntilBlocked(purging)
      await tx.update(schema.items).set({ name: e1(), memo: e1() }).where(drizzle.eq(schema.items.id, rows.item))
    })
    await purging
    expect(await left(rows)).toContain("item")
  })

  it("削除の前にグループが削除されて個人の行が増えたら、知らせ直すまで消さない", async () => {
    const { user, rows } = await notified()
    const group = await fixture.group(user)
    const shared = await fixture.rows(user, group, PLAIN)
    const { DrizzleGroupRepository } = await import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository")
    let deleting!: Promise<void>
    let purging!: ReturnType<typeof purge>
    await db.transaction(async (tx) => {
      await tx.select({ id: schema.groups.id }).from(schema.groups).where(drizzle.eq(schema.groups.id, group)).for("update")
      // グループの削除が、書き込みを止めるロックを取り、グループの行を待つ
      deleting = new DrizzleGroupRepository().delete(group)
      await waitUntilBlocked(deleting)
      purging = purge(day(180))
      await waitUntilBlocked([deleting, purging])
    })
    await deleting
    expect(await purging).toMatchObject({ processed: 0, failed: 0 })
    expect(await db.$count(schema.groups, drizzle.eq(schema.groups.id, group))).toBe(0)
    for (const kept of [rows, shared]) expect(await left(kept)).toEqual(ALL)
  })

  // Scenario: 期限の日数が決まっていなければ何もしない
  it("期限の設定がなければ、メールも送らず何も消さない", async () => {
    const { rows } = await notified()
    const disabled = { enabled: false, processed: 0, failed: 0, more: false }
    expect(await notify(day(400), { config: null })).toEqual(disabled)
    expect(await purge(day(400), { config: null })).toEqual(disabled)
    expect(await readDormantStatus(db, { config: null })).toMatchObject({ enabled: false, purgeable: 0 })
    expect(send).not.toHaveBeenCalled()
    expect(await left(rows)).toEqual(ALL)
  })

  // Scenario: 期限はリリースの日より前から数えない
  it("ずっと前に来なくなった人も、DORMANT_PURGE_START から数える", async () => {
    const user = await dormant("noKeys", new Date("2020-01-01T00:00:00Z"))
    await fixture.rows(user, null, PLAIN)
    const config = { ...CONFIG, startsAt: day(0) }
    expect(await notify(day(149), { config })).toMatchObject({ processed: 0 })
    await notify(day(150), { config })
    expect(send).toHaveBeenCalledExactlyOnceWith(emailOf(user), day(180))
  })

  // Scenario: 使い続けているセッションがあれば対象にならない
  it("最後に使った日時が古くても、セッションが新しければ対象にしない", async () => {
    const { user, rows } = await notified()
    await addSession(user, USED)
    await addSession(user, day(174))
    expect(await purge(day(180))).toMatchObject({ processed: 0 })
    expect(await status(day(180))).toMatchObject({ overdue: 0, dueWithin30Days: 0 })
    expect(await left(rows)).toEqual(ALL)
  })

  // Scenario: 外部のエージェントだけで使っている利用者は消さない
  it("最後に使った日時が古くても、外部のエージェントを使っていれば対象にしない", async () => {
    const { user, rows } = await notified("encrypting")
    const addToken = (lastUsedAt: Date | null) =>
      db.insert(schema.mcpTokens).values({
        id: crypto.randomUUID(),
        userId: user,
        name: "エージェント",
        proofHash: "h",
        wrappedDataKey: "w",
        keyGeneration: 1,
        scopes: ["read"],
        environment: "local",
        createdAt: USED,
        expiresAt: day(1000),
        lastUsedAt,
      })
    await addToken(null)
    expect(await status(day(180))).toMatchObject({ purgeable: 1 })
    await addToken(day(174))
    expect(await purge(day(180))).toMatchObject({ processed: 0, failed: 0 })
    expect(await status(day(180))).toMatchObject({ overdue: 0, dueWithin30Days: 0 })
    expect(await left(rows)).toEqual(ALL)
  })

  // Scenario: 30 日前に入った利用者に 1 回だけ知らせる
  it("同じ知らせは、続けて流しても同時に流しても 1 通だけ", async () => {
    const user = await dormant()
    await fixture.rows(user, null, PLAIN)
    let release!: () => void
    const sending = new Promise<void>((started) => {
      send.mockImplementation(() => {
        started()
        return new Promise<void>((resolve) => (release = resolve))
      })
    })
    const first = notify(day(150))
    await sending
    expect(await notify(day(150))).toMatchObject({ processed: 0, failed: 0 })
    release()
    expect(await first).toMatchObject({ processed: 1 })
    expect(await notify(day(151))).toMatchObject({ processed: 0 })
    expect(send).toHaveBeenCalledTimes(1)
    expect(await noticesOf(user)).toEqual([["30d", day(150)]])
  })

  // Scenario: 前の知らせの後に使った利用者には知らせ直す
  // Scenario: 知らせの後に増えた平文の行は知らせ直してから消す
  it.each([
    ["前の知らせの後に使った人", async (user: string) => db.update(schema.users).set({ lastSeenAt: day(174) }).where(drizzle.eq(schema.users.id, user))],
    ["前の知らせの後に平文の行が増えた人", async (_user: string, rows: Rows) => db.update(schema.tags).set({ updatedAt: day(174) }).where(drizzle.eq(schema.tags.id, rows.tag))],
  ])("%s は、記録が残っていても、30 日前から知らせ直すまで消さない", async (_label, change) => {
    const { user, rows } = await notified()
    await change(user, rows)
    const now = day(400)
    expect(await purge(now)).toMatchObject({ processed: 0 })
    await notify(now)
    expect(send).toHaveBeenCalledExactlyOnceWith(emailOf(user), day(430))
    // 前の 7 日前の知らせは残さない
    expect(await noticesOf(user)).toEqual([["30d", now]])
    expect(await purge(day(431))).toMatchObject({ processed: 0 })
    expect(await left(rows)).toEqual(ALL)
  })

  it("復号できない値がある人は消さず、失敗に数えて、ほかの人へ進む", async () => {
    const { rows: broken } = await notified()
    await db.execute(drizzle.sql`UPDATE items SET name = ${`s1.9.${"A".repeat(60)}`} WHERE id = ${broken.item}`)
    const { rows } = await notified()
    expect(await status(day(180))).toMatchObject({ purgeable: 1, failed: 1 })
    expect(await purge(day(180))).toEqual({ enabled: true, processed: 1, failed: 1, more: false })
    expect(await left(broken)).toEqual(ALL)
    expect(await left(rows)).toEqual([])
  })

  it("1 回の人数の上限で止まり、続きがあると返す", async () => {
    for (let i = 0; i < 3; i++) await notified()
    expect(await purge(day(180), { limit: 2 })).toEqual({ enabled: true, processed: 2, failed: 0, more: true })
    expect(await purge(day(180), { limit: 2 })).toEqual({ enabled: true, processed: 1, failed: 0, more: false })
  })

  // Scenario: status に期限で消す対象の人数が出る
  it("status は、対象・期限の近い人・知らせた人・消せる人を数えるだけで、何も変えない", async () => {
    const { user, rows } = await notified()
    const soon = await dormant("noKeys", day(20))
    await fixture.rows(soon, null, PLAIN)
    const late = await dormant()
    await fixture.rows(late, null, PLAIN)
    await fixture.rows(await dormant("noKeys", day(100)), null, PLAIN)
    expect(await status(day(180))).toEqual({
      enabled: true,
      overdue: 2,
      dueWithin30Days: 1,
      notifyDue: 2,
      notified30d: 1,
      notified7d: 1,
      purgeable: 1,
      failed: 0,
    })
    expect(send).not.toHaveBeenCalled()
    expect(await left(rows)).toEqual(ALL)
    expect(await noticesOf(user)).toHaveLength(2)
  })

  it("退会すると、知らせの記録も消える", async () => {
    const { user } = await notified()
    await db.delete(schema.users).where(drizzle.eq(schema.users.id, user))
    expect(await noticesOf(user)).toEqual([])
  })
})

type Tx = import("@/infrastructure/db/ownership").DbTransaction
