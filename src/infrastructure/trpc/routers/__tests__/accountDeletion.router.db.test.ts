// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { policies, resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import type { createAccountDeletions } from "@/test/accountDeletionDb"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createNotices } from "@/test/noticesDb"
import type { GroupChoice } from "@/shared/schemas/accountDeletion"

/**
 * 退会の申し込みの API（#360 の段階 3）を実 DB で確かめる。実行は account-deletion-purge.db.test.ts
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

type Notice = import("@/infrastructure/auth/email").EmailNotice
const mails = vi.hoisted(() => [] as { to: string; notice: unknown }[])
const record = vi.hoisted(() => async (userId: string, _label: string, notice: unknown) => {
  mails.push({ to: userId, notice })
})
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/notifyUserById", () => ({
  notifyUserById: record,
  notifyUsersById: async (userIds: string[], label: string, notice: unknown) => {
    for (const userId of userIds) await record(userId, label, notice)
  },
  notifyByEmail: record,
}))

const MIN = 60 * 1000
const DAY = 24 * 60 * MIN
const ENVIRONMENT = "test-deletion-router"

const transfer = (groupId: string, successorId: string): GroupChoice => ({ groupId, action: "transfer", successorId })
const remove = (groupId: string): GroupChoice => ({ groupId, action: "delete" })

describe.skipIf(!TEST_DB_URL)("accountDeletion ルーター（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let router: typeof import("../accountDeletion").accountDeletionRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>
  let deletions: ReturnType<typeof createAccountDeletions>
  let notices: ReturnType<typeof createNotices>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    router = (await import("../accountDeletion")).accountDeletionRouter
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(db, ENVIRONMENT)
    notices = createNotices(db)
  })
  beforeEach(() => {
    vi.stubEnv("VERCEL_ENV", ENVIRONMENT)
    resetRateLimiters()
    mails.length = 0
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })
  afterAll(async () => {
    await fixture?.cleanup()
  })

  const caller = (userId: string, sessionAge = 0) =>
    router.createCaller({ userId, sessionCreatedAt: new Date(Date.now() - sessionAge) })
  const request = (userId: string, choices: GroupChoice[] = [], confirmedKeyLossGroupIds: string[] = []) =>
    caller(userId).request({ choices, confirmedKeyLossGroupIds, expectedUserId: userId })
  const cancel = (userId: string, sessionAge = 0) => caller(userId, sessionAge).cancel({ expectedUserId: userId })
  const kindsTo = (userId: string) => mails.filter(({ to }) => to === userId).map(({ notice }) => (notice as Notice).kind)
  const refused = (code: string) => ({ code: "PRECONDITION_FAILED", message: `ACCOUNT_DELETION_${code}` })

  describe("申し込み", () => {
    it("7 日後の日付が返り、同じ日付のメールが本人に届き、データは何も消えない", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      const mine = await fixture.rows(owner, null, "牛乳")
      const before = Date.now()
      const { executeAfter } = await request(owner, [transfer(group, member)])

      expect(executeAfter.getTime()).toBeGreaterThanOrEqual(before + 7 * DAY)
      expect(executeAfter.getTime()).toBeLessThanOrEqual(Date.now() + 7 * DAY)
      expect(mails).toEqual([{ to: owner, notice: { kind: "account-deletion-requested", executeAfter } }])
      expect(await deletions.requestOf(owner)).toMatchObject({
        executeAfter, groupChoices: [transfer(group, member)], warnedGroupIds: [], environment: ENVIRONMENT,
      })
      expect(await caller(owner).status()).toEqual({ executeAfter })
      expect(Object.values(await deletions.read(mine)).every((row) => row?.userId === owner)).toBe(true)
      expect(await deletions.rolesOf(group)).toEqual({ [owner]: "owner", [member]: "member" })
    })

    it("10 分を過ぎたログインでは申し込めない", async () => {
      const user = await fixture.user()
      const input = { choices: [], confirmedKeyLossGroupIds: [], expectedUserId: user }
      await expect(caller(user, 11 * MIN).request(input)).rejects.toMatchObject({
        code: "FORBIDDEN", message: "SESSION_NOT_FRESH",
      })
      expect(await deletions.requestOf(user)).toBeUndefined()
      expect(mails).toEqual([])
    })

    it("鍵の準備をしていない人も、している人も申し込める", async () => {
      for (const state of ["noKeys", "migrated"] as const) {
        const user = await fixture.user(state)
        await request(user)
        expect(await deletions.requestOf(user)).toBeDefined()
      }
    })

    it("二重の申し込みは、期限も選んだ内容も変えず、メールも増えない", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      const first = await request(owner, [transfer(group, member)])
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3 * DAY })
      expect(await request(owner, [remove(group)])).toEqual(first)
      expect((await deletions.requestOf(owner))?.groupChoices).toEqual([transfer(group, member)])
      expect(mails).toHaveLength(1)
    })

    it("同時に申し込んでも 1 つだけで、メールも 1 通", async () => {
      const user = await fixture.user()
      const results = await Promise.all([request(user), request(user), request(user)])
      const saved = await deletions.requestOf(user)
      expect(results.map(({ executeAfter }) => executeAfter)).toEqual(Array(3).fill(saved?.executeAfter))
      expect(mails).toHaveLength(1)
    })

    it("1 日に 4 回目の申し込みは断られる。内容の誤りで断られた分と、取り消しは数えない", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      for (let i = 0; i < 5; i++) await expect(request(owner)).rejects.toMatchObject(refused("CHOICE_MISSING"))
      for (let i = 0; i < 3; i++) {
        await request(owner, [remove(group)])
        expect(await cancel(owner)).toEqual({ cancelled: true })
      }
      await expect(request(owner, [remove(group)])).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
      expect(await deletions.requestOf(owner)).toBeUndefined()
      expect(kindsTo(owner)).toHaveLength(6)
    })

    it("違う環境で受けた申し込みは、ないものとして扱い、申し込むと置き換える", async () => {
      const user = await fixture.user()
      await deletions.request(user, [], { environment: "production" })
      expect(await caller(user).status()).toBeNull()
      expect(await cancel(user)).toEqual({ cancelled: false })
      expect(await deletions.requestOf(user)).toMatchObject({ environment: "production" })
      const { executeAfter } = await request(user)
      expect(await deletions.requestOf(user)).toMatchObject({ environment: ENVIRONMENT, executeAfter })
      expect(kindsTo(user)).toEqual(["account-deletion-requested"])
    })
  })

  describe("グループの選択", () => {
    it("選び漏れがあると断り、preview で選ぶグループがわかる", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const [chosen, missed, alone] = [
        await fixture.group(owner, member), await fixture.group(owner, member), await fixture.group(owner),
      ]
      const joined = await fixture.group(member, owner)
      await expect(request(owner, [remove(chosen)])).rejects.toMatchObject(refused("CHOICE_MISSING"))
      expect(await deletions.requestOf(owner)).toBeUndefined()

      const { groups } = await caller(owner).preview()
      const summary = Object.fromEntries(groups.map((g) => [g.groupId, [g.role, g.members.length]]))
      expect(summary).toEqual({ [chosen]: ["owner", 1], [missed]: ["owner", 1], [alone]: ["owner", 0], [joined]: ["member", 1] })
      await request(owner, [remove(chosen), transfer(missed, member)])
    })

    it("オーナーでないグループ・入っていないグループ・ないグループは、同じ答えで断り、消える日も出ない", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const [joined, stranger] = [await fixture.group(owner, member), await fixture.group(owner)]
      for (const groupId of [joined, stranger, crypto.randomUUID()]) {
        await expect(request(member, [remove(groupId)])).rejects.toMatchObject(refused("GROUP_NOT_OWNED"))
      }
      expect(await caller(owner).groupNotice({ groupId: joined })).toBeNull()
    })

    it("メンバーでない人と本人は、引き継ぐ相手にできない", async () => {
      const [owner, member, stranger] = [await fixture.user(), await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      for (const successor of [stranger, owner]) {
        await expect(request(owner, [transfer(group, successor)])).rejects.toMatchObject(refused("SUCCESSOR_NOT_MEMBER"))
      }
      expect(await deletions.requestOf(owner)).toBeUndefined()
    })
  })

  describe("本人だけ", () => {
    it("ログインしていなければ、どの手続きも使えない", async () => {
      const anonymous = router.createCaller({})
      const input = { choices: [], confirmedKeyLossGroupIds: [], expectedUserId: "x" }
      const calls = [
        () => anonymous.preview(), () => anonymous.status(), () => anonymous.request(input),
        () => anonymous.cancel({ expectedUserId: "x" }), () => anonymous.groupNotice({ groupId: crypto.randomUUID() }),
      ]
      expect(calls).toHaveLength(Object.keys(router._def.procedures).length)
      for (const call of calls) await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    })

    it("ほかの人の申し込みを、作れず、取り消せず、見られない", async () => {
      const [victim, attacker] = [await fixture.user(), await fixture.user()]
      const input = { choices: [], confirmedKeyLossGroupIds: [], expectedUserId: victim }
      await expect(caller(attacker).request(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" })
      await expect(caller(attacker).request({ ...input, expectedUserId: attacker, userId: victim } as never)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      })
      expect([await deletions.requestOf(victim), await deletions.requestOf(attacker)]).toEqual([undefined, undefined])

      await request(victim)
      await expect(caller(attacker).cancel({ expectedUserId: victim })).rejects.toMatchObject({ code: "UNAUTHORIZED" })
      expect(await cancel(attacker)).toEqual({ cancelled: false })
      expect(await caller(attacker).status()).toBeNull()
      expect(await deletions.requestOf(victim)).toBeDefined()
      expect(kindsTo(victim)).toEqual(["account-deletion-requested"])
      expect(kindsTo(attacker)).toEqual([])
    })

    it("preview に、入っていないグループと、メンバーのメールアドレスは出ない", async () => {
      const [owner, member, stranger] = [await fixture.user(), await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      const others = await fixture.group(stranger, member)
      await db.update(schema.users).set({ name: "はなこ" }).where(drizzle.eq(schema.users.id, member))
      const preview = await caller(owner).preview()
      expect(preview.groups).toEqual([{
        groupId: group, role: "owner", isEncrypted: false, isLastKeyHolder: false,
        members: [{ userId: member, name: "はなこ", holdsKey: true }],
      }])
      const text = JSON.stringify(preview)
      for (const secret of [others, stranger, "example.com"]) expect(text).not.toContain(secret)
    })
  })

  describe("取り消し", () => {
    it("申し込みと別の、前からのログインでも、期限の後でも取り消せて、メールが届く。オーナーは変わらない", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      await request(owner, [transfer(group, member)])
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 8 * DAY })
      expect(await cancel(owner, 30 * DAY)).toEqual({ cancelled: true })
      expect(await caller(owner).status()).toBeNull()
      expect(kindsTo(owner)).toEqual(["account-deletion-requested", "account-deletion-cancelled"])
      expect(await deletions.rolesOf(group)).toEqual({ [owner]: "owner", [member]: "member" })
      expect(await deletions.execute(owner)).toEqual({ status: "skipped" })
      expect(await deletions.exists(owner)).toBe(true)
    })

    it("回数の上限に達していても取り消せて、申し込みがなければメールを送らない", async () => {
      const user = await fixture.user()
      await request(user)
      for (let i = 0; i < 5; i++) await policies.accountDeletion.check(user)
      expect(await cancel(user)).toEqual({ cancelled: true })
      for (let i = 0; i < 5; i++) expect(await cancel(user)).toEqual({ cancelled: false })
      expect(kindsTo(user)).toEqual(["account-deletion-requested", "account-deletion-cancelled"])
    })

    it("鍵をなくした人（鍵の組はあるが、暗号化したグループの鍵を持たない人）も取り消せる", async () => {
      const { devices } = await encrypted.encrypted(2)
      const waiting = devices[1].userId
      await request(waiting)
      expect(await cancel(waiting)).toEqual({ cancelled: true })
    })

    it("取り消しと実行が重なっても、取り消しか実行のどちらか 1 つになる", async () => {
      const user = await fixture.user()
      await deletions.request(user)
      const [cancelled, result] = await Promise.all([cancel(user), deletions.execute(user)])
      expect(cancelled.cancelled).toBe(result.status !== "executed")
      expect(await deletions.exists(user)).toBe(cancelled.cancelled)
    })
  })

  describe("鍵を持つ最後の人", () => {
    it("確かめないと申し込めず、確かめると残るメンバーにメールとグループの画面の知らせが届く", async () => {
      const { devices, groupId } = await encrypted.encrypted(3)
      const [owner, b, c] = devices.map((device) => device.userId)
      const choices = [transfer(groupId, b)]
      await expect(request(owner, choices)).rejects.toMatchObject(refused("KEY_LOSS_UNCONFIRMED"))
      expect(mails).toEqual([])
      const preview = await caller(owner).preview()
      expect(preview.groups).toMatchObject([{ groupId, isEncrypted: true, isLastKeyHolder: true }])
      expect(preview.groups[0].members.map(({ holdsKey }) => holdsKey)).toEqual([false, false])

      const { executeAfter } = await request(owner, choices, [groupId])
      expect((await deletions.requestOf(owner))?.warnedGroupIds).toEqual([groupId])
      for (const member of [b, c]) {
        expect(mails.filter(({ to }) => to === member)).toEqual([{ to: member, notice: { kind: "group-key-loss", executeAfter } }])
        expect(await caller(member).groupNotice({ groupId })).toEqual({ kind: "key-loss", executeAfter })
      }
      expect(kindsTo(owner)).toEqual(["account-deletion-requested"])
    })

    it("オーナーでなくても、抜けると読めなくなるグループは確かめが要る", async () => {
      const { devices, groupId } = await encrypted.encrypted(2)
      const [holder, waiting] = devices.map((device) => device.userId)
      const setRole = (userId: string, role: string) =>
        db.update(schema.groupMembers).set({ role }).where(
          drizzle.and(drizzle.eq(schema.groupMembers.groupId, groupId), drizzle.eq(schema.groupMembers.userId, userId))
        )
      await setRole(holder, "member")
      await setRole(waiting, "owner")
      await expect(request(holder)).rejects.toMatchObject(refused("KEY_LOSS_UNCONFIRMED"))
      await request(holder, [], [groupId])
      expect(kindsTo(waiting)).toEqual(["group-key-loss"])
    })

    it("消すグループは確かめなくてよく、読めなくなる知らせではなく消える日が出る", async () => {
      const { devices, groupId } = await encrypted.encrypted(2)
      const [owner, member] = devices.map((device) => device.userId)
      const { executeAfter } = await request(owner, [remove(groupId)])
      expect(kindsTo(member)).toEqual([])
      expect((await deletions.requestOf(owner))?.warnedGroupIds).toEqual([])
      expect(await caller(member).groupNotice({ groupId })).toEqual({ kind: "deletion", executeAfter })
    })

    it("ほかの人が鍵を持つと、確かめが要らなくなり、出ていた知らせも消える", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(2)
      const [owner, member] = devices
      await request(owner.userId, [transfer(groupId, member.userId)], [groupId])
      await encrypted.openApp(member, key)
      expect(await caller(member.userId).groupNotice({ groupId })).toBeNull()
      await cancel(owner.userId)
      // 確かめたグループの指定が余っていても、知らせたことにはしない
      await request(owner.userId, [transfer(groupId, member.userId)], [groupId])
      expect((await deletions.requestOf(owner.userId))?.warnedGroupIds).toEqual([])
    })

    it("申し込みをくり返しても、同じグループへのメールは 1 人 1 通だけで、画面の知らせは毎回出る", async () => {
      const { devices, groupId } = await encrypted.encrypted(2)
      const [owner, member] = devices.map((device) => device.userId)
      for (let i = 0; i < 3; i++) {
        const { executeAfter } = await request(owner, [transfer(groupId, member)], [groupId])
        expect(await caller(member).groupNotice({ groupId })).toEqual({ kind: "key-loss", executeAfter })
        await cancel(owner)
        expect(await caller(member).groupNotice({ groupId })).toBeNull()
      }
      expect(kindsTo(member)).toEqual(["group-key-loss"])
    })
  })

  describe("お知らせ（#376）", () => {
    // Scenario: 退会の流れが届く
    it("申し込みと取り消しが本人に残り、申し込みがない取り消しでは残らない", async () => {
      const user = await fixture.user()
      await cancel(user)
      expect(await notices.of(user)).toEqual([])
      await request(user)
      expect(await notices.kindsOf(user)).toEqual(["deletion_requested"])
      await cancel(user)
      expect(await notices.kindsOf(user)).toEqual(["deletion_cancelled", "deletion_requested"])
    })

    // Scenario: 二重の申し込みではお知らせが増えない
    it("二重の申し込みでは、見た後でも増えず、日時も変わらない", async () => {
      const user = await fixture.user()
      await request(user)
      const before = await notices.of(user)
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DAY })
      await request(user)
      expect(await notices.of(user)).toEqual(before)
      await notices.markAllRead(user)
      await Promise.all([request(user), request(user)])
      expect(await notices.of(user)).toHaveLength(1)
    })

    // Scenario: 鍵を持つ最後の人の退会が残る人に届く
    it("鍵を持つ最後の人が申し込むと、残るメンバー全員に届き、メールの上限を超えていても、くり返しても 1 件", async () => {
      const { devices, groupId } = await encrypted.encrypted(3)
      const [owner, b, c] = devices.map((device) => device.userId)
      await policies.groupKeyLossPerGroup.check(groupId)
      const choices = [transfer(groupId, b)]
      await expect(request(owner, choices)).rejects.toMatchObject(refused("KEY_LOSS_UNCONFIRMED"))
      expect(await notices.of(b)).toEqual([])
      for (let i = 0; i < 2; i++) {
        await request(owner, choices, [groupId])
        await cancel(owner)
      }
      expect(kindsTo(b)).toEqual([])
      for (const member of [b, c]) expect(await notices.of(member)).toMatchObject([{ kind: "group_key_loss", groupId }])
      expect(await notices.kindsOf(owner)).toEqual(["deletion_cancelled", "deletion_requested"])
    })

    it("消すグループでは、読めなくなるおそれは届かない", async () => {
      const { devices, groupId } = await encrypted.encrypted(2)
      await request(devices[0].userId, [remove(groupId)])
      expect(await notices.of(devices[1].userId)).toEqual([])
    })
  })

  describe("グループの画面の知らせ", () => {
    it("消える日はメンバー全員に出て、だれの申し込みかは返さず、メンバーでない人は取れない", async () => {
      const [owner, member, stranger] = [await fixture.user(), await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      const { executeAfter } = await request(owner, [remove(group)])
      for (const userId of [owner, member]) {
        expect(await caller(userId).groupNotice({ groupId: group })).toEqual({ kind: "deletion", executeAfter })
      }
      const denied = { code: "FORBIDDEN" }
      await expect(caller(stranger).groupNotice({ groupId: group })).rejects.toMatchObject(denied)
      await expect(caller(stranger).groupNotice({ groupId: crypto.randomUUID() })).rejects.toMatchObject(denied)
    })

    it("引き継ぐグループ・オーナーでなくなった人の選択・違う環境の申し込みでは出ない", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      const notice = () => caller(member).groupNotice({ groupId: group })
      await request(owner, [transfer(group, member)])
      expect(await notice()).toBeNull()

      const update = (values: object) =>
        db.update(schema.accountDeletions).set(values).where(drizzle.eq(schema.accountDeletions.userId, owner))
      await update({ groupChoices: [remove(group)] })
      expect(await notice()).toMatchObject({ kind: "deletion" })
      await update({ environment: "production" })
      expect(await notice()).toBeNull()
      await update({ environment: ENVIRONMENT })
      await db.update(schema.groupMembers).set({ role: "member" }).where(drizzle.eq(schema.groupMembers.userId, owner))
      expect(await notice()).toBeNull()
    })
  })
})
