// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import {
  deriveQrLookupValue,
  generateQrSecret,
  hashSecretValue,
  memberProof,
  sealGroupKey,
  wrapForQr,
  wrapForSelf,
  type GroupKey,
} from "@/modules/e2ee/domain/crypto"
import type { GroupChoice } from "@/shared/schemas/accountDeletion"
import type { createAccountDeletions } from "@/test/accountDeletionDb"
import { afterRoundTrips } from "@/test/dbRace"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { accessOf, applicant, rotation, type TestDevice } from "@/test/groupKeyDevice"
import { createNotices } from "@/test/noticesDb"

/**
 * グループの商品を外部のエージェントに使わせる設定と、メンバーの許可（#428 の 1.2〜1.4）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/groupInviteMail", () => ({ sendGroupInviteMail: async () => "sent" }))

const ROUNDS = 10
const emailOf = (userId: string) => `${userId}@example.com`
const transfer = (groupId: string, successorId: string): GroupChoice => ({ groupId, action: "transfer", successorId })

describe.skipIf(!TEST_DB_URL)("外部のエージェントの設定と許可（実 DB）", () => {
  let client: import("postgres").Sql
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let agentsRouter: typeof import("../groupAgents").groupAgentsRouter
  let invitesRouter: typeof import("../groupInvites").groupInvitesRouter
  let identityRouter: typeof import("../identity").identityRouter
  let notificationsRouter: typeof import("../notifications").notificationsRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>
  let notices: ReturnType<typeof createNotices>
  let deletions: ReturnType<typeof createAccountDeletions>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    agentsRouter = (await import("../groupAgents")).groupAgentsRouter
    invitesRouter = (await import("../groupInvites")).groupInvitesRouter
    identityRouter = (await import("../identity")).identityRouter
    notificationsRouter = (await import("../notifications")).notificationsRouter
    // ルーターと別の接続にして、退会の実行を本当に同時に動かす
    client = (await import("postgres")).default(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
    const other = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(other)
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
    notices = createNotices(db)
  })
  beforeEach(() => {
    resetRateLimiters()
    vi.stubEnv("MCP_SERVER", "on")
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    await fixture?.cleanup()
    await client?.end()
  })

  const context = (userId: string) => ({ userId, clientIp: "203.0.113.9" }) as never
  const agents = ({ userId }: { userId: string }) => agentsRouter.createCaller(context(userId))
  const invites = ({ userId }: { userId: string }) => invitesRouter.createCaller(context(userId))
  const identity = ({ userId }: { userId: string }) => identityRouter.createCaller(context(userId))
  const stateOf = async (who: TestDevice, groupId: string) => (await agents(who).get({ groupId })).state
  const agentNoticesOf = async ({ userId }: { userId: string }) =>
    (await notices.kindsOf(userId)).filter((kind) => kind.startsWith("group_agents_"))
  const rowsOf = async (groupId: string) => ({
    group: (await db.select().from(schema.groups).where(eq(schema.groups.id, groupId)))[0],
    members: await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, groupId)),
  })

  /** allowed 人目までが許可した、オンのグループ */
  async function agentGroup(count: number, allowed = count) {
    const group = await encrypted.encrypted(count)
    const access = await accessOf(group.key)
    await agents(group.devices[0]).enable(access)
    for (const device of group.devices.slice(1, allowed)) await agents(device).allow(access)
    return { ...group, access }
  }

  async function requested(owner: TestDevice, groupId: string, who: TestDevice, agentsAcknowledged?: true) {
    const { id: inviteId } = await invites(owner).invite({ groupId, email: emailOf(who.userId) })
    await invites(who).requestJoin({ inviteId, ...applicant(who), agentsAcknowledged })
  }

  async function approve(owner: TestDevice, key: GroupKey, who: TestDevice) {
    const target = { userId: who.userId, publicKey: who.identity.publicKey }
    await invites(owner).approve({
      ...(await accessOf(key)),
      ...target,
      sealed: await sealGroupKey(key, target),
      memberProof: await memberProof(key, who.userId, who.identity.publicKey),
    })
  }

  async function qrOf(owner: TestDevice, key: GroupKey) {
    const secret = generateQrSecret()
    const lookupValue = await deriveQrLookupValue(secret)
    await invites(owner).createQr({
      ...(await accessOf(key)),
      lookupHash: await hashSecretValue(lookupValue),
      wrapped: await wrapForQr(secret, key),
    })
    return lookupValue
  }

  async function joinByQr(who: TestDevice, key: GroupKey, lookupValue: string, agentsAcknowledged?: true) {
    await invites(who).joinByQr({
      lookupValue,
      ...applicant(who),
      selfWrapped: await wrapForSelf(who.dataKey, who.userId, key),
      memberProof: await memberProof(key, who.userId, who.identity.publicKey),
      agentsAcknowledged,
    })
  }

  describe("オンと許可", () => {
    // Scenario: 全員が許可するまで使えない / まだの人の名前はオーナーだけに出る
    it("全員が許可するまで使えず、まだの人はオーナーにだけ返る", async () => {
      const { devices: [a, b, c], groupId, access } = await agentGroup(3, 2)
      expect(await agents(a).get({ groupId })).toEqual({
        serverOn: true, encrypted: true, isOwner: true, state: "waiting", allowedByMe: true, deleteAllowed: false,
        pendingCount: 1, pendingUserIds: [c.userId],
      })
      expect(await agents(b).get({ groupId })).toMatchObject({ state: "waiting", pendingCount: 1, pendingUserIds: null })
      await agents(c).allow(access)
      for (const device of [a, b, c]) expect(await stateOf(device, groupId)).toBe("usable")
    })

    // Scenario: 1 人だけのグループはすぐ使える
    it("1 人だけのグループは、オンにするとすぐ使える", async () => {
      const { devices: [a], groupId } = await agentGroup(1)
      expect(await stateOf(a, groupId)).toBe("usable")
    })

    // Scenario: 暗号化の済んでいないグループではオンにできない
    it("平文のグループと、切り替えの途中のグループでは、オンにできず、何も変わらない", async () => {
      // どちらも今は作れないので、DB に直接作る
      const { devices: [a], groupId, key } = await encrypted.encrypted(1)
      await db.update(schema.groups).set({ migratedAt: null }).where(eq(schema.groups.id, groupId))
      await expect(agents(a).enable(await accessOf(key))).rejects.toMatchObject({ message: "E2EE_GROUP_NOT_MIGRATED" })
      const plain = await fixture.plainGroup(a.userId)
      await expect(agents(a).enable({ ...(await accessOf(key)), groupId: plain })).rejects.toThrow()
      for (const id of [groupId, plain]) {
        expect((await rowsOf(id)).group.agentsRequestedAt).toBeNull()
        expect(await agents(a).get({ groupId: id })).toMatchObject({ encrypted: false, state: "off" })
      }
    })

    // Scenario: メンバーは設定を変えられない / 鍵を持つことを示せない人は許可できない
    it("オーナーでない人・メンバーでない人・正しくない通行の値は断り、行は変わらない", async () => {
      const { devices: [a, b], groupId, access } = await agentGroup(2, 1)
      const outsider = await encrypted.device()
      const wrong = { ...access, accessValue: b.identity.proof }
      const before = await rowsOf(groupId)
      const refused: [Promise<unknown>, string][] = [
        [agents(b).enable(access), "E2EE_GROUP_NOT_OWNER"],
        [agents(b).disable({ groupId }), "E2EE_GROUP_NOT_OWNER"],
        [agents(b).setDelete({ ...access, allowed: true }), "E2EE_GROUP_NOT_OWNER"],
        [agents(outsider).get({ groupId }), "E2EE_GROUP_NOT_MEMBER"],
        [agents(outsider).allow(access), "E2EE_GROUP_NOT_MEMBER"],
        [agents(outsider).disable({ groupId }), "E2EE_GROUP_NOT_MEMBER"],
        [agents(b).allow(wrong), "E2EE_GROUP_ACCESS_INVALID"],
        [agents(a).setDelete({ ...wrong, allowed: true }), "E2EE_GROUP_ACCESS_INVALID"],
      ]
      await Promise.all(refused.map(([work, message]) => expect(work).rejects.toMatchObject({ message })))
      expect(await rowsOf(groupId)).toEqual(before)
    })

    // Scenario: オフにすると許可を取り直す / 設定をオフにすると削除の許しも消える
    it("オフにすると、許可と削除の許しが行から消え、もう一度オンにしても戻らない", async () => {
      const { devices: [a, b], groupId, access } = await agentGroup(2)
      await agents(a).setDelete({ ...access, allowed: true })
      expect(await agents(b).get({ groupId })).toMatchObject({ state: "usable", deleteAllowed: true })
      await agents(a).disable({ groupId })
      const { group, members } = await rowsOf(groupId)
      expect([group.agentsRequestedAt, group.agentsDeleteAllowedAt]).toEqual([null, null])
      expect(members.map((member) => member.agentsAllowedAt)).toEqual([null, null])
      await agents(a).enable(access)
      expect(await stateOf(a, groupId)).toBe("waiting")
      await agents(b).allow(access)
      expect(await agents(a).get({ groupId })).toMatchObject({ state: "usable", deleteAllowed: false })
    })

    // Scenario: 削除はオーナーが別に許す
    it("「削除も許す」はほかの人に届き、全員の許可はそのまま残る", async () => {
      const { devices: [a, b], groupId, access } = await agentGroup(2)
      const { members } = await rowsOf(groupId)
      await agents(a).setDelete({ ...access, allowed: true })
      expect((await rowsOf(groupId)).members).toEqual(members)
      expect(await agentNoticesOf(b)).toContain("group_agents_delete_enabled")
      expect(await agentNoticesOf(a)).not.toContain("group_agents_delete_enabled")
    })

    it("始める側だけ回数を数え、上限に達しても止められる", async () => {
      const { devices: [a], groupId, access } = await agentGroup(1)
      let limited = 0
      for (let i = 0; i < 61; i++) {
        await agents(a).setDelete({ ...access, allowed: true }).catch((error) => {
          expect(error).toMatchObject({ code: "TOO_MANY_REQUESTS" })
          limited++
        })
      }
      expect(limited).toBeGreaterThan(0)
      await agents(a).setDelete({ groupId, allowed: false })
      await agents(a).disable({ groupId })
      expect(await stateOf(a, groupId)).toBe("off")
    })

    it("MCP_SERVER が off でもオフにできる", async () => {
      const { devices: [a], groupId, access } = await agentGroup(1)
      vi.stubEnv("MCP_SERVER", "off")
      expect(await agents(a).get({ groupId })).toMatchObject({ serverOn: false, state: "usable" })
      await expect(agents(a).setDelete({ ...access, allowed: true })).rejects.toMatchObject({ message: "E2EE_AGENTS_SERVER_OFF" })
      await agents(a).disable({ groupId })
      expect(await stateOf(a, groupId)).toBe("off")
    })
  })

  describe("参加", () => {
    // Scenario: 参加する前に見せて、参加で許可になる
    it("オンだと見せてから参加した人は、承認でも QR でも許可したことになり、使えるまま", async () => {
      const { devices: [a], groupId, key } = await agentGroup(1)
      const [byMail, byQr] = [await encrypted.device(), await encrypted.device()]
      await invites(a).invite({ groupId, email: emailOf(byMail.userId) })
      const [received] = await invites(byMail).listReceived()
      expect(received).toMatchObject({ agentsOn: true })
      await invites(byMail).requestJoin({ inviteId: received.id, ...applicant(byMail), agentsAcknowledged: true })
      expect(await invites(a).listRequests({ groupId })).toMatchObject([{ stopsAgents: false }])
      await approve(a, key, byMail)
      const lookupValue = await qrOf(a, key)
      expect(await invites(byQr).openQr({ lookupValue })).toMatchObject({ agentsOn: true })
      await joinByQr(byQr, key, lookupValue, true)
      expect(await stateOf(a, groupId)).toBe("usable")
      for (const joined of [byMail, byQr]) {
        expect(await agents(joined).get({ groupId })).toMatchObject({ allowedByMe: true })
        expect(await agentNoticesOf(joined)).toEqual([])
      }
    })

    // Scenario: 見せた後にオンになったグループでは許可にならない
    it.each([undefined, true] as const)("オフのときの申し込みは、後でオンになっても許可にならない（印: %s）", async (mark) => {
      const { devices: [a], groupId, key } = await encrypted.encrypted(1)
      const jiro = await encrypted.device()
      await requested(a, groupId, jiro, mark)
      expect(await invites(a).listRequests({ groupId })).toMatchObject([{ stopsAgents: false }])
      await agents(a).enable(await accessOf(key))
      expect(await invites(a).listRequests({ groupId })).toMatchObject([{ stopsAgents: true }])
      await approve(a, key, jiro)
      expect(await agents(a).get({ groupId })).toMatchObject({ state: "waiting", pendingUserIds: [jiro.userId] })
      expect(await agentNoticesOf(jiro)).toEqual(["group_agents_requested"])
    })

    it("オンのときの印は、オフにしてもう一度オンにしたら使わない", async () => {
      const { devices: [a], groupId, key, access } = await agentGroup(1)
      const jiro = await encrypted.device()
      await requested(a, groupId, jiro, true)
      await agents(a).disable({ groupId })
      await agents(a).enable(access)
      await approve(a, key, jiro)
      expect(await stateOf(a, groupId)).toBe("waiting")
    })

    // Scenario: 送り直したオンの要求は何も変えない
    it("オンの要求がもう一度届いても、オンだと見て申し込んだ人は、承認で許可したことになる", async () => {
      const { devices: [a, b], groupId, key, access } = await agentGroup(2)
      const jiro = await encrypted.device()
      await requested(a, groupId, jiro, true)
      const [rows, kinds] = [await rowsOf(groupId), await agentNoticesOf(b)]
      await agents(a).enable(access)
      expect(await rowsOf(groupId)).toEqual(rows)
      expect(await agentNoticesOf(b)).toEqual(kinds)
      await approve(a, key, jiro)
      expect(await stateOf(a, groupId)).toBe("usable")
    })

    // Scenario: 参加し直した人の許可は残っていない / 許可していない人が入ると止まる
    it("許可していた人が外され、印のない参加をし直すと、許可は残っておらず止まる", async () => {
      const { devices: [a, b, c], groupId, key } = await agentGroup(3)
      await identity(a).removeMember({ groupId, userId: b.userId })
      expect(await stateOf(a, groupId)).toBe("usable")
      // 人を外した後は、鍵を入れ替えるまで招待できない
      const { next, input } = await rotation(key, a, [c])
      await encrypted.keys.rotate(a.userId, input)
      await joinByQr(b, next, await qrOf(a, next))
      expect(await agents(a).get({ groupId })).toMatchObject({ state: "waiting", pendingUserIds: [b.userId] })
      expect(await agentNoticesOf(c)).toContain("group_agents_disabled")
    })

    // Scenario: 許可の途中で加わった人にも許可を求める
    it("許可を待つグループに、許可の付かない人が加わると、その人に許可を求める", async () => {
      const { devices: [a], groupId, key } = await agentGroup(2, 1)
      const jiro = await encrypted.device()
      await joinByQr(jiro, key, await qrOf(a, key))
      expect(await agentNoticesOf(jiro)).toEqual(["group_agents_requested"])
      expect(await agents(a).get({ groupId })).toMatchObject({ pendingCount: 2 })
    })

    // Scenario: メンバーが QR を読み直しても許可は変わらない
    it("まだ許可していないメンバーが QR を読み直しても、許可は付かない", async () => {
      const { devices: [a, b], groupId, key } = await agentGroup(2, 1)
      const before = await rowsOf(groupId)
      await joinByQr(b, key, await qrOf(a, key), true)
      expect(await rowsOf(groupId)).toEqual(before)
      expect(await agentNoticesOf(b)).toEqual(["group_agents_requested"])
    })
  })

  describe("退出と退会", () => {
    // Scenario: 最後のまだの人が抜けると使えるようになる
    it.each(["抜ける", "外される", "退会する"] as const)("最後のまだの人が%sと使えるようになり、残る人に届く", async (how) => {
      const { devices: [a, b, c], groupId } = await agentGroup(3, 2)
      if (how === "退会する") {
        await deletions.request(c.userId)
        expect((await deletions.execute(c.userId)).status).toBe("executed")
      } else {
        await identity(how === "抜ける" ? c : a).removeMember({ groupId, userId: c.userId })
      }
      expect(await stateOf(a, groupId)).toBe("usable")
      expect(await agentNoticesOf(b)).toContain("group_agents_enabled")
      // 外したのが自分なら、結果は画面に出ているので届かない
      expect(await agentNoticesOf(a)).toEqual(how === "外される" ? [] : ["group_agents_enabled"])
      if (how !== "退会する") expect(await agentNoticesOf(c)).not.toContain("group_agents_enabled")
    })

    // Scenario: 引き継いでも設定は変わらない
    it("使えるグループのオーナーが退会しても使えるままで、引き継いだ人がオフにできる", async () => {
      const { devices: [a, b, c], groupId, key } = await agentGroup(3)
      await encrypted.openApp(b, key)
      const kinds = await agentNoticesOf(c)
      await deletions.request(a.userId, [transfer(groupId, b.userId)])
      expect((await deletions.execute(a.userId)).status).toBe("executed")
      expect(await agents(b).get({ groupId })).toMatchObject({ isOwner: true, state: "usable", allowedByMe: true })
      expect(await agentNoticesOf(c)).toEqual(kinds)
      await agents(b).disable({ groupId })
      expect(await stateOf(c, groupId)).toBe("off")
    })

    // Scenario: まだ許可していない人が引き継いでも許可できる
    it("まだ許可していない人が引き継いでも、許可すると、ほかの人の許可を取り直さずに使える", async () => {
      const { devices: [a, b, c], groupId, key, access } = await agentGroup(3, 1)
      await encrypted.openApp(b, key)
      await agents(c).allow(access)
      await deletions.request(a.userId, [transfer(groupId, b.userId)])
      expect((await deletions.execute(a.userId)).status).toBe("executed")
      expect(await agents(b).get({ groupId })).toMatchObject({ isOwner: true, state: "waiting", allowedByMe: false })
      await agents(b).allow(access)
      expect(await stateOf(c, groupId)).toBe("usable")
    })
  })

  describe("お知らせ", () => {
    const requestNoticeOf = async ({ userId }: TestDevice) =>
      (await notificationsRouter.createCaller(context(userId)).list({})).notices.find(
        ({ kind }) => kind === "group_agents_requested"
      )

    // Scenario: 許可の求めが届き、許可すると済みになる
    it("許可の求めが届き、許可すると済みになる", async () => {
      const { devices: [, b], groupId, access } = await agentGroup(2, 1)
      expect(await requestNoticeOf(b)).toMatchObject({ groupId, isDone: false })
      await agents(b).allow(access)
      expect(await requestNoticeOf(b)).toMatchObject({ isDone: true })
    })

    // Scenario: 使えるようになったことが 1 回だけ届く
    it("最後の 1 人が許可を送り直しても、使えるようになったお知らせは、ほかの人に 1 件ずつ", async () => {
      const { devices: [a, b, c], access } = await agentGroup(3)
      await notices.markAllRead(a.userId)
      await agents(c).allow(access)
      const enabledOf = async (who: TestDevice) =>
        (await agentNoticesOf(who)).filter((kind) => kind === "group_agents_enabled").length
      expect([await enabledOf(a), await enabledOf(b), await enabledOf(c)]).toEqual([1, 1, 0])
    })

    // Scenario: 取り下げただけでは止まった知らせを出さない
    it("全員がそろう前にオフにすると、止まった知らせは出ず、許可の求めは済みになる", async () => {
      const { devices: [a, b, c], groupId } = await agentGroup(3, 2)
      await agents(a).disable({ groupId })
      for (const device of [b, c]) {
        expect(await agentNoticesOf(device)).toEqual(["group_agents_requested"])
        expect(await requestNoticeOf(device)).toMatchObject({ isDone: true })
      }
    })

    it("使えるグループをオフにすると、ほかの人に届く", async () => {
      const { devices: [a, b], groupId } = await agentGroup(2)
      await agents(a).disable({ groupId })
      expect(await agentNoticesOf(b)).toContain("group_agents_disabled")
      expect(await agentNoticesOf(a)).not.toContain("group_agents_disabled")
    })
  })

  describe("同時に動いたとき", () => {
    /** 片方を少しずつ遅らせて、いろいろな重なり方で両方を流す */
    const race = (round: number, first: () => Promise<unknown>, second: () => Promise<unknown>) =>
      Promise.allSettled([first(), afterRoundTrips(db, round % 5).then(second)])

    it("許可とオフが重なっても、オフの後に許可は残らない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        resetRateLimiters()
        const { devices: [a, b], groupId, access } = await agentGroup(2, 1)
        const [allowed, disabled] = await race(i, () => agents(b).allow(access), () => agents(a).disable({ groupId }))
        expect(disabled.status).toBe("fulfilled")
        if (allowed.status === "rejected") expect(allowed.reason).toMatchObject({ message: "E2EE_GROUP_AGENTS_OFF" })
        const { group, members } = await rowsOf(groupId)
        expect([group.agentsRequestedAt, ...members.map((member) => member.agentsAllowedAt)]).toEqual([null, null, null])
      }
    })

    it("最後の 2 人の許可が重なっても、使えるようになり、お知らせは 1 件ずつ", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        resetRateLimiters()
        const { devices: [a, b, c], groupId, access } = await agentGroup(3, 1)
        const results = await race(i, () => agents(b).allow(access), () => agents(c).allow(access))
        expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"])
        expect(await stateOf(a, groupId)).toBe("usable")
        expect(await agentNoticesOf(a)).toEqual(["group_agents_enabled"])
      }
    })

    it("参加とオンが重なっても、許可していない人がいるのに使える扱いにはならない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        resetRateLimiters()
        const { devices: [a], groupId, key } = await encrypted.encrypted(1)
        const jiro = await encrypted.device()
        const lookupValue = await qrOf(a, key)
        const access = await accessOf(key)
        const results = await race(i, () => joinByQr(jiro, key, lookupValue, true), () => agents(a).enable(access))
        expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"])
        const { state, pendingUserIds } = await agents(a).get({ groupId })
        const { allowedByMe } = await agents(jiro).get({ groupId })
        // 参加が先なら、オンのときに許可を求める。オンが先なら、印のとおり許可になる
        expect([state, pendingUserIds]).toEqual(allowedByMe ? ["usable", []] : ["waiting", [jiro.userId]])
        expect(await agentNoticesOf(jiro)).toEqual(allowedByMe ? [] : ["group_agents_requested"])
      }
    })

    it.each(["外す", "退会"] as const)("最後のまだの人の許可と%sが重なっても、デッドロックせず、使えるようになる", async (how) => {
      for (let i = 0; i < ROUNDS; i++) {
        resetRateLimiters()
        const { devices: [a, b, c], groupId, access } = await agentGroup(3, 2)
        if (how === "退会") await deletions.request(c.userId)
        const leave = () =>
          how === "退会" ? deletions.execute(c.userId) : identity(a).removeMember({ groupId, userId: c.userId })
        const [allowed, left] = await race(i, () => agents(c).allow(access), leave)
        expect(left.status).toBe("fulfilled")
        if (allowed.status === "rejected") expect(allowed.reason).toMatchObject({ message: "E2EE_GROUP_NOT_MEMBER" })
        expect(await stateOf(a, groupId)).toBe("usable")
        expect((await agentNoticesOf(b)).filter((kind) => kind === "group_agents_enabled")).toHaveLength(1)
      }
    })

    it("許可と、オーナーの退会（引き継ぎ）が重なっても、どちらも成功し、許可が残る", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        resetRateLimiters()
        const { devices: [a, b], groupId, key, access } = await agentGroup(2, 1)
        await encrypted.openApp(b, key)
        await deletions.request(a.userId, [transfer(groupId, b.userId)])
        const [allowed, executed] = await race(i, () => agents(b).allow(access), () => deletions.execute(a.userId))
        expect(allowed.status).toBe("fulfilled")
        expect(executed).toMatchObject({ status: "fulfilled", value: { status: "executed" } })
        expect(await agents(b).get({ groupId })).toMatchObject({ isOwner: true, state: "usable", allowedByMe: true })
      }
    })
  })
})
