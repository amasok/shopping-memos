// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { memberProof, sealGroupKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import type { createAccountDeletions } from "@/test/accountDeletionDb"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { accessOf, applicant, createDevice, identityInput, runReset, type TestDevice } from "@/test/groupKeyDevice"
import { createNotices } from "@/test/noticesDb"

/**
 * 招待・申し込み・承認・断りのお知らせ（#376 の 1.3）を実 DB で確かめる。メールは送らない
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
const ROUNDS = 10
const emailOf = (userId: string) => `${userId}@example.com`

describe.skipIf(!TEST_DB_URL)("グループの招待と申し込みのお知らせ（実 DB）", () => {
  let client: import("postgres").Sql
  /** ルーターが使う接続と別の接続。退会の実行を、本当に同時に動かす */
  let other: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let router: typeof import("../groupInvites").groupInvitesRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>
  let notices: ReturnType<typeof createNotices>
  let deletions: ReturnType<typeof createAccountDeletions>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    client = (await import("postgres")).default(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
    other = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    router = (await import("../groupInvites")).groupInvitesRouter
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
    notices = createNotices(db)
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(other)
  })
  beforeEach(() => resetRateLimiters())
  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  const caller = (userId: string) => router.createCaller({ userId, clientIp: "203.0.113.9" } as never)
  const invite = (owner: TestDevice, groupId: string, email: string) => caller(owner.userId).invite({ groupId, email })

  async function requested(owner: TestDevice, groupId: string, who: TestDevice): Promise<string> {
    const { id } = await invite(owner, groupId, emailOf(who.userId))
    await caller(who.userId).requestJoin({ inviteId: id, ...applicant(who) })
    return id
  }

  async function approval(key: GroupKey, who: TestDevice) {
    const target = { userId: who.userId, publicKey: who.identity.publicKey }
    return {
      ...(await accessOf(key)),
      ...target,
      sealed: await sealGroupKey(key, target),
      memberProof: await memberProof(key, who.userId, who.identity.publicKey),
    }
  }

  async function renewed(userId: string): Promise<TestDevice> {
    await runReset(db, userId)
    const device = await createDevice(db, userId, 2)
    await encrypted.identities.registerIdentity(userId, await identityInput(device))
    return device
  }

  describe("招待", () => {
    // Scenario: 招待が登録済みの宛先に届く / 登録していない人への招待でも応答は変わらない
    it("登録済みの宛先の人だけに届き、応答は登録していない人のときと同じ形で、行にグループの ID は入らない", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const jiro = await fixture.user()
      const known = await invite(devices[0], groupId, emailOf(jiro))
      expect(await notices.of(jiro)).toMatchObject([{ kind: "invite_received", groupId: "", readAt: null }])
      expect(JSON.stringify(known)).not.toContain(groupId)

      const count = async () => (await notices.of(jiro)).length + (await notices.of(devices[0].userId)).length
      const before = await count()
      const unknown = await invite(devices[0], groupId, `${crypto.randomUUID()}@example.com`)
      expect(Object.keys(unknown).sort()).toEqual(Object.keys(known).sort())
      expect(unknown.mail).toBe(known.mail)
      expect(await count()).toBe(before)
    })

    it("招待で流す文の数は、相手が登録済みかで変わらない", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const jiro = await fixture.user()
      const log = vi.spyOn(console, "log").mockImplementation(() => {})
      const statements = async (email: string) => {
        log.mockClear()
        await invite(devices[0], groupId, email)
        return log.mock.calls.filter(([label]) => String(label).includes("[SQL]")).map(([, query]) => query)
      }
      try {
        const known = await statements(emailOf(jiro))
        expect(known.length).toBeGreaterThan(0)
        expect(await statements(`${crypto.randomUUID()}@example.com`)).toEqual(known)
      } finally {
        log.mockRestore()
      }
    })

    // Scenario: 申し込みをくり返しても 1 件のまま
    it("招待と取り消しを 10 回くり返しても 1 件で、日時は最後の招待のもの", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const jiro = await fixture.user()
      let last = 0
      for (let i = 0; i < 10; i++) {
        last = Date.now()
        const { id } = await invite(devices[0], groupId, emailOf(jiro))
        await caller(devices[0].userId).cancel({ groupId, inviteId: id })
      }
      const rows = await notices.of(jiro)
      expect(rows).toHaveLength(1)
      expect(rows[0].createdAt.getTime()).toBeGreaterThanOrEqual(last)
    })

    // Scenario: 多くのグループから招待されても 1 件
    it("30 個のグループから招待されても 1 件", async () => {
      const jiro = await fixture.user()
      for (let i = 0; i < 30; i++) {
        resetRateLimiters()
        const { devices, groupId } = await encrypted.switching(1)
        await invite(devices[0], groupId, emailOf(jiro))
      }
      expect(await notices.of(jiro)).toHaveLength(1)
    })

    it("もう申し込んでいる人をもう一度招待しても増えない。申し込みの期限が過ぎていれば知らせる", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const jiro = await encrypted.device()
      await requested(devices[0], groupId, jiro)
      await notices.markAllRead(jiro.userId)
      await invite(devices[0], groupId, emailOf(jiro.userId))
      expect(await notices.of(jiro.userId)).toHaveLength(1)

      await db
        .update(schema.groupJoinRequests)
        .set({ requestedAt: new Date(Date.now() - 8 * DAY) })
        .where(drizzle.eq(schema.groupJoinRequests.userId, jiro.userId))
      await invite(devices[0], groupId, emailOf(jiro.userId))
      expect(await notices.of(jiro.userId)).toHaveLength(2)
    })

    it("断られた招待（オーナーでない・もうメンバー）では、お知らせはできない", async () => {
      const { devices, groupId } = await encrypted.encrypted(2)
      const outsider = await fixture.user()
      await expect(invite(devices[1], groupId, emailOf(outsider))).rejects.toThrow()
      await expect(invite(devices[0], groupId, emailOf(devices[1].userId))).rejects.toThrow()
      expect(await notices.of(outsider)).toEqual([])
      expect(await notices.of(devices[1].userId)).toEqual([])
    })
  })

  describe("申し込み", () => {
    // Scenario: 参加の申し込みが鍵を持つオーナーに届く
    it("参加の申し込みは、鍵を持つオーナーだけに届く", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(2)
      const [owner, member] = devices
      await encrypted.openApp(member, key)
      const jiro = await encrypted.device()
      await requested(owner, groupId, jiro)
      expect(await notices.of(owner.userId)).toMatchObject([{ kind: "join_requested", groupId }])
      expect(await notices.of(member.userId)).toEqual([])
      expect(await notices.kindsOf(jiro.userId)).toEqual(["invite_received"])
    })

    it("オーナーが鍵待ちなら、承認できないので届かない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(2)
      const [owner, member] = devices
      await encrypted.openApp(member, key)
      const jiro = await encrypted.device()
      const { id } = await invite(owner, groupId, emailOf(jiro.userId))
      await renewed(owner.userId)
      await notices.markAllRead(owner.userId)
      await caller(jiro.userId).requestJoin({ inviteId: id, ...applicant(jiro) })
      expect(await notices.kindsOf(owner.userId)).not.toContain("join_requested")
      expect(await notices.of(member.userId)).toEqual([])
    })

    // Scenario: 鍵の渡し直しの申し込みが渡せる人に届く
    it("渡し直しの申し込みは、鍵を持つほかのメンバー全員に届き、鍵を待っている人と本人には届かない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(4)
      const [owner, holder, waiting, lost] = devices
      await encrypted.openApp(holder, key)
      const again = await renewed(lost.userId)
      await caller(lost.userId).requestRekey({ groupId, ...applicant(again) })
      for (const { userId } of [owner, holder]) {
        expect(await notices.of(userId)).toMatchObject([{ kind: "rekey_requested", groupId }])
      }
      expect(await notices.of(waiting.userId)).toEqual([])
      expect(await notices.kindsOf(lost.userId)).not.toContain("rekey_requested")
    })
  })

  describe("承認と断り", () => {
    // Scenario: 承認と断りが申し込んだ人に届く
    it("承認・断り・申し込みのある招待の取り消しが、それぞれの人に届き、断りにグループの ID は入らない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const owner = devices[0]
      const [approved, declined, cancelled] = [await encrypted.device(), await encrypted.device(), await encrypted.device()]
      await requested(owner, groupId, approved)
      await requested(owner, groupId, declined)
      const inviteId = await requested(owner, groupId, cancelled)
      await caller(owner.userId).approve(await approval(key, approved))
      await caller(owner.userId).reject({ groupId, userId: declined.userId })
      await caller(owner.userId).cancel({ groupId, inviteId })
      const answerTo = async ({ userId }: TestDevice) =>
        (await notices.of(userId)).filter(({ kind }) => kind !== "invite_received").map(({ kind, groupId: id }) => [kind, id])
      expect(await answerTo(approved)).toEqual([["join_approved", groupId]])
      expect(await answerTo(declined)).toEqual([["join_declined", ""]])
      expect(await answerTo(cancelled)).toEqual([["join_declined", ""]])
    })

    it("申し込みのない招待・期限の過ぎた申し込み・ほかのグループの招待の取り消しと、本人の辞退では、断りは届かない", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const owner = devices[0]
      const [idle, expired, self, elsewhere] = [
        await encrypted.device(), await encrypted.device(), await encrypted.device(), await encrypted.device(),
      ]
      const { id } = await invite(owner, groupId, emailOf(idle.userId))
      await caller(owner.userId).cancel({ groupId, inviteId: id })
      const late = await requested(owner, groupId, expired)
      await db
        .update(schema.groupJoinRequests)
        .set({ requestedAt: new Date(Date.now() - 8 * DAY) })
        .where(drizzle.eq(schema.groupJoinRequests.userId, expired.userId))
      await caller(owner.userId).cancel({ groupId, inviteId: late })
      await caller(self.userId).decline({ inviteId: await requested(owner, groupId, self) })
      const second = await encrypted.encrypted(1)
      const foreign = await requested(second.devices[0], second.groupId, elsewhere)
      await caller(owner.userId).cancel({ groupId, inviteId: foreign })
      for (const { userId } of [idle, expired, self, elsewhere]) {
        expect(await notices.kindsOf(userId)).toEqual(["invite_received"])
      }
    })

    it("渡し直しの承認と断りでは、申し込んだ人にお知らせはできない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(2)
      const [owner, lost] = devices
      const again = await renewed(lost.userId)
      await notices.markAllRead(lost.userId)
      const before = await notices.of(lost.userId)
      await caller(lost.userId).requestRekey({ groupId, ...applicant(again) })
      await caller(owner.userId).reject({ groupId, userId: lost.userId })
      await caller(lost.userId).requestRekey({ groupId, ...applicant(again) })
      await caller(owner.userId).approve(await approval(key, again))
      expect(await notices.of(lost.userId)).toEqual(before)
    })

    // Scenario: 失敗した出来事のお知らせは残らない
    it("承認が途中で失敗したら、申し込んだ人にお知らせはできない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const jiro = await encrypted.device()
      await requested(devices[0], groupId, jiro)
      const input = await approval(key, jiro)
      const name = `fail_wrap_${jiro.userId.replaceAll("-", "")}`
      await db.execute(drizzle.sql.raw(`
        CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
        CREATE TRIGGER ${name} BEFORE INSERT ON e2ee_group_key_wraps FOR EACH ROW
          WHEN (NEW.user_id = '${jiro.userId}') EXECUTE FUNCTION ${name}();`))
      try {
        await expect(caller(devices[0].userId).approve(input)).rejects.toThrow()
      } finally {
        await db.execute(drizzle.sql.raw(`DROP TRIGGER ${name} ON e2ee_group_key_wraps; DROP FUNCTION ${name}();`))
      }
      expect(await notices.kindsOf(jiro.userId)).toEqual(["invite_received"])
    })
  })

  // Scenario: 招待された人の退会と重なっても招待は失敗しない
  describe("相手の退会の実行と重なったとき", () => {
    it.each([false, true])("招待も退会も成功し、消えた人のお知らせは残らない（見ていない招待がある: %s）", async (hasUnread) => {
      for (let i = 0; i < ROUNDS; i++) {
        resetRateLimiters()
        const { devices, groupId } = await encrypted.switching(1)
        const jiro = await fixture.user()
        if (hasUnread) await invite(devices[0], groupId, emailOf(jiro))
        await deletions.request(jiro)
        const [invited, executed] = await Promise.all([
          invite(devices[0], groupId, emailOf(jiro)),
          deletions.execute(jiro),
        ])
        expect(invited.mail).toBe("sent")
        expect(executed.status).toBe("executed")
        expect(await notices.of(jiro)).toEqual([])
      }
    })

    it.each(["reject", "cancel"] as const)("申し込んだ人の退会と、オーナーの %s が重なっても、デッドロックしない", async (how) => {
      for (let i = 0; i < ROUNDS; i++) {
        resetRateLimiters()
        const { devices, groupId } = await encrypted.encrypted(1)
        const owner = caller(devices[0].userId)
        const jiro = await encrypted.device()
        const inviteId = await requested(devices[0], groupId, jiro)
        await deletions.request(jiro.userId)
        const decide = () =>
          how === "reject" ? owner.reject({ groupId, userId: jiro.userId }) : owner.cancel({ groupId, inviteId })
        const [decided, executed] = await Promise.allSettled([decide(), deletions.execute(jiro.userId)])
        expect(executed).toMatchObject({ status: "fulfilled", value: { status: "executed" } })
        // 退会が先なら、断る申し込みはもうない
        if (decided.status === "rejected") expect(decided.reason).toMatchObject({ message: "E2EE_GROUP_REQUEST_NOT_FOUND" })
        expect(await notices.of(jiro.userId)).toEqual([])
      }
    })
  })
})
