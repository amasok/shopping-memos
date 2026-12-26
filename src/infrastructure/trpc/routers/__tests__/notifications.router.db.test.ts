// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { memberProof, sealGroupKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import type { createAccountDeletions } from "@/test/accountDeletionDb"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { accessOf, applicant, createDevice, identityInput, runReset, type TestDevice } from "@/test/groupKeyDevice"
import { createNotices } from "@/test/noticesDb"

/**
 * お知らせの一覧と「見た」の API（#376 の 1.6）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/groupInviteMail", () => ({ sendGroupInviteMail: async () => "sent" }))

const DAY = 24 * 60 * 60 * 1000
const ENVIRONMENT = "test-notifications-router"
const BASE = Date.now() - 60 * 60 * 1000
const at = (seconds: number) => new Date(BASE + seconds * 1000)
const emailOf = (userId: string) => `${userId}@example.com`

describe.skipIf(!TEST_DB_URL)("notifications ルーター（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let router: typeof import("../notifications").notificationsRouter
  let invites: typeof import("../groupInvites").groupInvitesRouter
  let identity: typeof import("../identity").identityRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>
  let notices: ReturnType<typeof createNotices>
  let deletions: ReturnType<typeof createAccountDeletions>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    router = (await import("../notifications")).notificationsRouter
    invites = (await import("../groupInvites")).groupInvitesRouter
    identity = (await import("../identity")).identityRouter
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
    notices = createNotices(db)
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(db, ENVIRONMENT)
  })
  beforeEach(() => {
    vi.stubEnv("VERCEL_ENV", ENVIRONMENT)
    resetRateLimiters()
  })
  afterEach(() => vi.unstubAllEnvs())
  afterAll(async () => {
    await fixture?.cleanup()
  })

  const list = (userId: string) => router.createCaller({ userId } as never).list()
  const markRead = (userId: string, seen: { id: string; createdAt: Date }[], expectedUserId = userId) =>
    router.createCaller({ userId } as never).markRead({
      notices: seen.map(({ id, createdAt }) => ({ id, createdAt })),
      expectedUserId,
    })
  const groupsAs = (userId: string) => invites.createCaller({ userId, clientIp: "203.0.113.9" } as never)

  async function insert(userId: string, over: Partial<typeof schema.notifications.$inferInsert> = {}) {
    const row = { id: crypto.randomUUID(), userId, kind: "passkey_added", createdAt: at(1), ...over }
    await db.insert(schema.notifications).values(row)
    return row
  }

  /** その種類のお知らせの、済んだかと、まだ見ていない件数 */
  async function stateOf(userId: string, kind: string) {
    const { notices: rows, unreadCount } = await list(userId)
    return { isDone: rows.find((row) => row.kind === kind)?.isDone, unreadCount }
  }

  async function requested(owner: TestDevice, groupId: string, who: TestDevice): Promise<string> {
    const { id } = await groupsAs(owner.userId).invite({ groupId, email: emailOf(who.userId) })
    await groupsAs(who.userId).requestJoin({ inviteId: id, ...applicant(who) })
    return id
  }

  async function approve(by: TestDevice, key: GroupKey, who: TestDevice) {
    const target = { userId: who.userId, publicKey: who.identity.publicKey }
    await groupsAs(by.userId).approve({
      ...(await accessOf(key)),
      ...target,
      sealed: await sealGroupKey(key, target),
      memberProof: await memberProof(key, who.userId, who.identity.publicKey),
    })
  }

  describe("一覧", () => {
    // Scenario: ログインしていなければ読めない
    it("ログインしていなければ、読むのも見たことにするのも断る", async () => {
      const anonymous = router.createCaller({ userId: null } as never)
      const denied = { code: "UNAUTHORIZED" }
      await expect(anonymous.list()).rejects.toMatchObject(denied)
      const input = { notices: [{ id: crypto.randomUUID(), createdAt: at(1) }], expectedUserId: "u" }
      await expect(anonymous.markRead(input)).rejects.toMatchObject(denied)
    })

    it("新しい順に返し、グループに関わらない種類の groupId は null にする", async () => {
      const user = await fixture.user()
      const groupId = crypto.randomUUID()
      const old = await insert(user, { readAt: at(5) })
      const recent = await insert(user, { kind: "group_removed", groupId, createdAt: at(9) })
      const plain = { itemCount: null, activities: null, isDone: false }
      expect(await list(user)).toEqual({
        notices: [
          { ...plain, id: recent.id, kind: "group_removed", groupId, createdAt: at(9), readAt: null },
          { ...plain, id: old.id, kind: "passkey_added", groupId: null, createdAt: at(1), readAt: at(5) },
        ],
        unreadCount: 1,
      })
    })

    it("グループの商品への操作の内訳を、受け取り手だけに返す。読めない形の内訳は null にする", async () => {
      const [user, other] = [await fixture.user(), await fixture.user()]
      const groupId = crypto.randomUUID()
      const activities = [{ userId: other, itemCount: 2, deleted: [{ id: "id-1", value: "e1.gx.y", count: 2 }] }]
      const over = { kind: "group_agent_items_deleted", groupId, itemCount: 2 }
      await insert(user, { ...over, details: activities })
      await insert(user, { ...over, details: { broken: true }, readAt: at(0), createdAt: at(0) })
      expect((await list(user)).notices).toMatchObject([
        { ...over, activities },
        { ...over, activities: null },
      ])
      expect(await list(other)).toEqual({ notices: [], unreadCount: 0 })
    })

    it("外部のエージェントの操作の件数を返す", async () => {
      const user = await fixture.user()
      await insert(user, { kind: "mcp_items_added", itemCount: 12 })
      expect((await list(user)).notices).toMatchObject([{ kind: "mcp_items_added", groupId: null, itemCount: 12 }])
    })

    it("50 件まで返し、件数は一覧に入らない古いものも数える", async () => {
      const user = await fixture.user()
      for (let i = 0; i < 55; i++) {
        await insert(user, { kind: "group_removed", groupId: crypto.randomUUID(), createdAt: at(i) })
      }
      const { notices: rows, unreadCount } = await list(user)
      expect(rows).toHaveLength(50)
      expect(rows[0].createdAt).toEqual(at(54))
      expect(unreadCount).toBe(55)
    })

    // Scenario: 知らない種類の行は飛ばす
    it("知らない種類の行は、一覧にも件数にも入れず、50 件の枠も使わない", async () => {
      const user = await fixture.user()
      await insert(user)
      for (let i = 0; i < 50; i++) await insert(user, { kind: `future_${i}`, createdAt: at(10 + i) })
      const { notices: rows, unreadCount } = await list(user)
      expect(rows.map(({ kind }) => kind)).toEqual(["passkey_added"])
      expect(unreadCount).toBe(1)
    })
  })

  describe("見たことにする", () => {
    // Scenario: ほかの人のお知らせは読めず変えられない
    it("ほかの人のお知らせとないお知らせは、エラーにならずに 0 件で終わり、変わらない", async () => {
      const [a, b] = [await fixture.user(), await fixture.user()]
      const theirs = await insert(b)
      const missing = { id: crypto.randomUUID(), createdAt: at(1) }
      expect(await markRead(a, [theirs])).toEqual(await markRead(a, [missing]))
      expect(await markRead(a, [theirs])).toEqual({ updated: 0 })
      expect((await notices.of(b))[0].readAt).toBeNull()
      expect((await list(a)).notices).toEqual([])
    })

    it("渡したものだけを見たことにし、もう一度渡しても、見た時刻は変わらない", async () => {
      const user = await fixture.user()
      const seen = await insert(user)
      const other = await insert(user, { kind: "passkey_removed" })
      expect(await markRead(user, [seen])).toEqual({ updated: 1 })
      const rows = await notices.of(user)
      expect(rows.find(({ id }) => id === seen.id)?.readAt).not.toBeNull()
      expect(rows.find(({ id }) => id === other.id)?.readAt).toBeNull()
      expect((await list(user)).unreadCount).toBe(1)
      expect(await markRead(user, [seen])).toEqual({ updated: 0 })
      expect(await notices.of(user)).toEqual(rows)
    })

    // Scenario: 一覧を見た後に来たお知らせは残る
    it("一覧を読んだ後に日時が新しくなったお知らせは、見たことにしない", async () => {
      const user = await fixture.user()
      const { runWithNotices } = await import("@/modules/notifications/infrastructure/runWithNotices")
      const add = (now: Date) => runWithNotices(db, (_tx, writer) => writer.add([user], { kind: "passkey_added" }, now))
      await add(at(1))
      const { notices: seen } = await list(user)
      await add(at(2))
      expect(await markRead(user, seen)).toEqual({ updated: 0 })
      expect((await list(user)).unreadCount).toBe(1)
      expect(await markRead(user, (await list(user)).notices)).toEqual({ updated: 1 })
    })

    it("画面の思っている利用者が違えば断る", async () => {
      const [a, b] = [await fixture.user(), await fixture.user()]
      const mine = await insert(a)
      await expect(markRead(a, [mine], b)).rejects.toMatchObject({ code: "UNAUTHORIZED" })
      expect((await notices.of(a))[0].readAt).toBeNull()
    })
  })

  describe("対応が済んだか", () => {
    // Scenario: 承認した申し込みは件数から消える / 申し込みが 1 つでも残っていれば消えない
    it("参加の申し込みは、1 つでも残っていれば「まだ」で、全部なくなると済んで件数から消える", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const [first, second] = [await encrypted.device(), await encrypted.device()]
      await requested(devices[0], groupId, first)
      await requested(devices[0], groupId, second)
      const state = () => stateOf(devices[0].userId, "join_requested")
      expect(await state()).toEqual({ isDone: false, unreadCount: 1 })
      await approve(devices[0], key, first)
      expect(await state()).toEqual({ isDone: false, unreadCount: 1 })
      await groupsAs(devices[0].userId).reject({ groupId, userId: second.userId })
      expect(await state()).toEqual({ isDone: true, unreadCount: 0 })
    })

    it("申し込みの期限が過ぎても済みになり、ほかのグループの申し込みには左右されない", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const jiro = await encrypted.device()
      await requested(devices[0], groupId, jiro)
      await insert(devices[0].userId, { kind: "join_requested", groupId: crypto.randomUUID() })
      expect((await list(devices[0].userId)).notices.map(({ isDone }) => isDone)).toEqual([false, true])
      await db
        .update(schema.groupJoinRequests)
        .set({ requestedAt: new Date(Date.now() - 8 * DAY) })
        .where(drizzle.eq(schema.groupJoinRequests.userId, jiro.userId))
      expect((await list(devices[0].userId)).unreadCount).toBe(0)
    })

    it("鍵の渡し直しは、ほかのメンバーが承認しても済みになり、参加の申し込みとは別に見る", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(3)
      const [owner, holder, lost] = devices
      await encrypted.openApp(holder, key)
      await runReset(db, lost.userId)
      const renewed = await createDevice(db, lost.userId, 2)
      await encrypted.identities.registerIdentity(lost.userId, await identityInput(renewed))
      await groupsAs(lost.userId).requestRekey({ groupId, ...applicant(renewed) })
      await insert(owner.userId, { kind: "join_requested", groupId })
      expect(await stateOf(owner.userId, "rekey_requested")).toEqual({ isDone: false, unreadCount: 1 })
      expect(await stateOf(owner.userId, "join_requested")).toMatchObject({ isDone: true })
      await approve(holder, key, renewed)
      expect(await stateOf(owner.userId, "rekey_requested")).toEqual({ isDone: true, unreadCount: 0 })
    })

    // Scenario: 取り消された招待は件数から消える
    it("招待は、取り消し・本人の申し込みで済みになり、別の招待が残っていれば「まだ」", async () => {
      const [one, two] = [await encrypted.encrypted(1), await encrypted.encrypted(1)]
      const jiro = await encrypted.device()
      const invite = async ({ devices, groupId }: typeof one) =>
        (await groupsAs(devices[0].userId).invite({ groupId, email: emailOf(jiro.userId) })).id
      const [first, second] = [await invite(one), await invite(two)]
      const state = () => stateOf(jiro.userId, "invite_received")
      expect(await state()).toEqual({ isDone: false, unreadCount: 1 })
      await groupsAs(one.devices[0].userId).cancel({ groupId: one.groupId, inviteId: first })
      expect(await state()).toEqual({ isDone: false, unreadCount: 1 })
      await groupsAs(jiro.userId).requestJoin({ inviteId: second, ...applicant(jiro) })
      expect(await state()).toEqual({ isDone: true, unreadCount: 0 })
    })

    // Scenario: 読めなくなるおそれがなくなると済みになる
    describe("データを読めなくなるおそれ", () => {
      async function warned() {
        const group = await encrypted.encrypted(3)
        const [owner, member] = group.devices
        const { groupId } = group
        await deletions.request(owner.userId, [{ groupId, action: "transfer", successorId: member.userId }], {
          warnedGroupIds: [groupId],
          executeAfter: new Date(Date.now() + DAY),
        })
        await insert(member.userId, { kind: "group_key_loss", groupId })
        const state = () => stateOf(member.userId, "group_key_loss")
        expect(await state()).toEqual({ isDone: false, unreadCount: 1 })
        return { ...group, owner, member, state }
      }
      const done = { isDone: true, unreadCount: 0 }

      it("退会が取り消されると済みになる", async () => {
        const { owner, state } = await warned()
        await db.delete(schema.accountDeletions).where(drizzle.eq(schema.accountDeletions.userId, owner.userId))
        expect(await state()).toEqual(done)
      })

      it("ほかのメンバーが鍵を受け取ると済みになる", async () => {
        const { devices, key, state } = await warned()
        await encrypted.openApp(devices[2], key)
        expect(await state()).toEqual(done)
      })

      it("グループが消えるか、自分が抜けると済みになる", async () => {
        const gone = await warned()
        await identity
          .createCaller({ userId: gone.owner.userId } as never)
          .deleteGroup({ id: gone.groupId, confirmDataLoss: true })
        expect(await gone.state()).toMatchObject({ isDone: true })
        const left = await warned()
        await identity
          .createCaller({ userId: left.member.userId } as never)
          .removeMember({ groupId: left.groupId, userId: left.member.userId })
        expect(await left.state()).toEqual(done)
      })

      it("違う環境の申し込みと、知らせていないグループでは済みになり、同じグループに消える知らせがあっても「まだ」", async () => {
        const { groupId, owner, state } = await warned()
        const update = (userId: string, values: object) =>
          db.update(schema.accountDeletions).set(values).where(drizzle.eq(schema.accountDeletions.userId, userId))
        await update(owner.userId, { environment: "production" })
        expect(await state()).toEqual(done)
        await update(owner.userId, { environment: ENVIRONMENT, warnedGroupIds: [] })
        expect(await state()).toEqual(done)
        await update(owner.userId, { warnedGroupIds: [groupId], groupChoices: [{ groupId, action: "delete" }] })
        expect(await state()).toEqual({ isDone: false, unreadCount: 1 })
        // 自分の申し込みは、自分への知らせの理由にならない
        await insert(owner.userId, { kind: "group_key_loss", groupId })
        expect(await stateOf(owner.userId, "group_key_loss")).toEqual(done)
      })
    })
  })
})
