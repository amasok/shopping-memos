// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import {
  deriveQrLookupValue,
  generateQrSecret,
  hashSecretValue,
  memberProof,
  openQrWrap,
  sealGroupKey,
  wrapForQr,
  wrapForSelf,
  type GroupKey,
} from "@/modules/e2ee/domain/crypto"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { accessOf, applicant, createDevice, identityInput, rotation, runReset, type TestDevice } from "@/test/groupKeyDevice"

/**
 * 暗号化したグループの招待と参加の API（#300 の 1.6）を実 DB で確かめる。メールは送らない
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const sendMail = vi.hoisted(() => vi.fn())
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/groupInviteMail", () => ({ sendGroupInviteMail: sendMail }))

const DAY = 24 * 60 * 60 * 1000
const emailOf = (userId: string) => `${userId}@example.com`

describe.skipIf(!TEST_DB_URL)("groupInvites ルーター（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let router: typeof import("../groupInvites").groupInvitesRouter
  let identity: typeof import("../identity").identityRouter
  let pull: typeof import("@/modules/sync/application/services/SyncPullService").syncPullService
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    router = (await import("../groupInvites")).groupInvitesRouter
    identity = (await import("../identity")).identityRouter
    pull = (await import("@/modules/sync/application/services/SyncPullService")).syncPullService
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
  })

  beforeEach(() => {
    resetRateLimiters()
    sendMail.mockReset().mockResolvedValue("sent")
  })
  afterAll(async () => {
    await fixture?.cleanup()
  })

  const caller = (userId: string) => router.createCaller({ userId, clientIp: "203.0.113.9" } as never)
  const membersOf = async (groupId: string) =>
    (await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, groupId))).map((m) => m.userId)
  const requestsOf = (groupId: string) =>
    db.select().from(schema.groupJoinRequests).where(eq(schema.groupJoinRequests.groupId, groupId))
  const invitesOf = (groupId: string) =>
    db.select().from(schema.groupEmailInvites).where(eq(schema.groupEmailInvites.groupId, groupId))
  const wrapOf = async (keyId: string, userId: string) =>
    (await db.select().from(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.keyId, keyId))).find(
      (wrap) => wrap.userId === userId
    )

  /** 招待された人が申し込む */
  async function requested(owner: TestDevice, groupId: string, who: TestDevice): Promise<void> {
    await caller(owner.userId).invite({ groupId, email: emailOf(who.userId) })
    const [invite] = await caller(who.userId).listReceived()
    await caller(who.userId).requestJoin({ inviteId: invite.id, ...applicant(who) })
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

  async function shownQr(by: TestDevice, key: GroupKey) {
    const secret = generateQrSecret()
    const lookupValue = await deriveQrLookupValue(secret)
    const created = await caller(by.userId).createQr({
      ...(await accessOf(key)),
      lookupHash: await hashSecretValue(lookupValue),
      wrapped: await wrapForQr(secret, key),
    })
    return { secret, lookupValue, ...created }
  }

  async function qrJoin(who: TestDevice, key: GroupKey, lookupValue: string) {
    return {
      lookupValue,
      ...applicant(who),
      selfWrapped: await wrapForSelf(who.dataKey, who.userId, key),
      memberProof: await memberProof(key, who.userId, who.identity.publicKey),
    }
  }

  describe("メールの招待", () => {
    it("招待したアドレスの人だけに招待が見え、申し込める", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const [owner] = devices
      const [jiro, saburo] = [await encrypted.device(), await encrypted.device()]
      const { id } = await caller(owner.userId).invite({ groupId, email: emailOf(jiro.userId).toUpperCase() })

      expect(await caller(saburo.userId).listReceived()).toEqual([])
      await expect(
        caller(saburo.userId).requestJoin({ inviteId: id, ...applicant(saburo) })
      ).rejects.toMatchObject({ message: "E2EE_GROUP_INVITE_INVALID" })

      const [received] = await caller(jiro.userId).listReceived()
      expect(received).toMatchObject({ id, requested: false })
      // グループの名前と ID は、承認されるまで返さない
      expect(JSON.stringify(received)).not.toContain(groupId)
      await caller(jiro.userId).requestJoin({ inviteId: id, ...applicant(jiro) })
      expect((await caller(jiro.userId).listReceived())[0]).toMatchObject({ requested: true })
    })

    it("アドレスは暗号化して置き、オーナーだけに見せる", async () => {
      const { devices, groupId } = await encrypted.encrypted(2)
      const [owner, member] = devices
      const email = `${crypto.randomUUID()}@example.com`
      await caller(owner.userId).invite({ groupId, email })
      const [row] = await db.execute<{ email: string }>(
        (await import("drizzle-orm")).sql`SELECT email FROM group_email_invites WHERE group_id = ${groupId}`
      )
      expect(row.email).toMatch(/^s1\./)
      expect(await caller(owner.userId).list({ groupId })).toMatchObject([{ email }])
      await expect(caller(member.userId).list({ groupId })).rejects.toMatchObject({ message: "E2EE_GROUP_NOT_OWNER" })
    })

    it("オーナーでない人・メンバーでない人・平文のグループでは招待できない", async () => {
      const { devices, groupId } = await encrypted.encrypted(2)
      const outsider = await encrypted.device()
      const input = { groupId, email: emailOf(outsider.userId) }
      await expect(caller(devices[1].userId).invite(input)).rejects.toMatchObject({ message: "E2EE_GROUP_NOT_OWNER" })
      await expect(caller(outsider.userId).invite(input)).rejects.toMatchObject({ message: "E2EE_GROUP_NOT_MEMBER" })
      const plain = await fixture.plainGroup(devices[0].userId)
      await expect(caller(devices[0].userId).invite({ ...input, groupId: plain })).rejects.toMatchObject({
        message: "E2EE_GROUP_NOT_STARTED",
      })
      expect(sendMail).not.toHaveBeenCalled()
    })

    it("招待の応答から、相手が登録しているかは分からない", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const [owner] = devices
      const known = await caller(owner.userId).invite({ groupId, email: emailOf(await fixture.user()) })
      const unknown = await caller(owner.userId).invite({ groupId, email: `${crypto.randomUUID()}@example.com` })
      expect(Object.keys(known).sort()).toEqual(Object.keys(unknown).sort())
      expect([known.mail, unknown.mail]).toEqual(["sent", "sent"])
      expect(sendMail).toHaveBeenCalledTimes(2)
    })

    it("メールを送れなくても招待は残り、相手の画面に出る", async () => {
      sendMail.mockResolvedValue("unavailable")
      const { devices, groupId } = await encrypted.encrypted(1)
      const jiro = await encrypted.device()
      const result = await caller(devices[0].userId).invite({ groupId, email: emailOf(jiro.userId) })
      expect(result.mail).toBe("unavailable")
      expect(await caller(jiro.userId).listReceived()).toMatchObject([{ id: result.id }])
    })

    it("もう一度招待すると同じ招待の期限が延び、有効な招待は 20 件まで", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const owner = caller(devices[0].userId)
      const first = await owner.invite({ groupId, email: "a0@example.com" })
      await db.update(schema.groupEmailInvites).set({ expiresAt: new Date(Date.now() + DAY) }).where(eq(schema.groupEmailInvites.id, first.id))
      const again = await owner.invite({ groupId, email: "a0@example.com" })
      expect(again.id).toBe(first.id)
      expect((await invitesOf(groupId))[0].expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * DAY)
      for (let i = 1; i < 20; i++) await owner.invite({ groupId, email: `a${i}@example.com` })
      await expect(owner.invite({ groupId, email: "a20@example.com" })).rejects.toMatchObject({
        message: "E2EE_GROUP_INVITE_LIMIT",
      })
      // すでにある相手への再送は、上限の間もできる
      await expect(owner.invite({ groupId, email: "a19@example.com" })).resolves.toMatchObject({ mail: "sent" })
      expect(await invitesOf(groupId)).toHaveLength(20)
    })

    it("取り消すと招待と申し込みが消え、断っても消える", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const [owner] = devices
      const jiro = await encrypted.device()
      for (const drop of [
        (inviteId: string) => caller(owner.userId).cancel({ groupId, inviteId }),
        (inviteId: string) => caller(jiro.userId).decline({ inviteId }),
      ]) {
        await requested(owner, groupId, jiro)
        await drop((await invitesOf(groupId))[0].id)
        expect(await invitesOf(groupId)).toEqual([])
        expect(await requestsOf(groupId)).toEqual([])
      }
    })
  })

  describe("申し込みと承認", () => {
    it("承認されるまでは、データもグループの名前も取れない。承認すると包みとメンバーが同時に入る", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1, (id, [a]) => fixture.rows(a.userId, id, "牛乳"))
      const [owner] = devices
      const jiro = await encrypted.device()
      await requested(owner, groupId, jiro)
      const before = await pull.pull(jiro.userId, undefined, 4)
      expect(JSON.stringify(before)).not.toContain(groupId)
      expect(await identity.createCaller({ userId: jiro.userId } as never).getGroups()).toEqual([])

      expect(await caller(owner.userId).listRequests({ groupId })).toMatchObject([
        { userId: jiro.userId, kind: "join", publicKey: jiro.identity.publicKey, email: emailOf(jiro.userId) },
      ])
      await caller(owner.userId).approve(await approval(key, jiro))
      expect(await membersOf(groupId)).toContain(jiro.userId)
      expect(await wrapOf(key.keyId, jiro.userId)).toMatchObject({ sealed: expect.stringMatching(/^g1\./), selfWrapped: null })
      expect(await invitesOf(groupId)).toEqual([])
      expect(await requestsOf(groupId)).toEqual([])
      const after = await pull.pull(jiro.userId, undefined, 4)
      expect(JSON.stringify(after)).toContain(groupId)
      // 版 3 のアプリは、参加したら更新に進む
      await expect(pull.pull(jiro.userId, undefined, 3)).rejects.toThrow()
    })

    it("すでにメンバーの人は招待も申し込みもできず、渡し直しの申し込みは変わらない", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const [owner] = devices
      const jiro = await encrypted.device()
      const { id: inviteId } = await caller(owner.userId).invite({ groupId, email: emailOf(jiro.userId) })
      await db.insert(schema.groupMembers).values({ id: crypto.randomUUID(), groupId, userId: jiro.userId, role: "member" })
      await caller(jiro.userId).requestRekey({ groupId, ...applicant(jiro) })
      const before = await requestsOf(groupId)
      await expect(
        caller(owner.userId).invite({ groupId, email: emailOf(jiro.userId) })
      ).rejects.toMatchObject({ message: "E2EE_GROUP_ALREADY_MEMBER" })
      await expect(caller(jiro.userId).requestJoin({ inviteId, ...applicant(jiro) })).rejects.toMatchObject({
        message: "E2EE_GROUP_ALREADY_MEMBER",
      })
      expect(await requestsOf(groupId)).toEqual(before)
    })

    it("申し込みの後に招待の期限が過ぎたら、承認できない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const [owner] = devices
      const jiro = await encrypted.device()
      await requested(owner, groupId, jiro)
      await db.update(schema.groupEmailInvites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.groupEmailInvites.groupId, groupId))
      expect(await caller(owner.userId).listRequests({ groupId })).toEqual([])
      await expect(caller(owner.userId).approve(await approval(key, jiro))).rejects.toMatchObject({
        message: "E2EE_GROUP_REQUEST_NOT_FOUND",
      })
      expect(await membersOf(groupId)).not.toContain(jiro.userId)
    })

    it("参加を承認できるのはオーナーだけ", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(2)
      const [owner, member] = devices
      await encrypted.openApp(member, key)
      const jiro = await encrypted.device()
      await requested(owner, groupId, jiro)
      expect(await caller(member.userId).listRequests({ groupId })).toEqual([])
      await expect(caller(member.userId).approve(await approval(key, jiro))).rejects.toMatchObject({
        message: "E2EE_GROUP_REQUEST_NOT_FOUND",
      })
    })

    it("申し込みの後に作り直した人には、開けない包みを入れない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const [owner] = devices
      const jiro = await encrypted.device()
      await requested(owner, groupId, jiro)
      await runReset(db, jiro.userId)
      expect(await requestsOf(groupId)).toEqual([])
      const renewed = await createDevice(db, jiro.userId, 2)
      await encrypted.identities.registerIdentity(jiro.userId, await identityInput(renewed))
      const [invite] = await caller(jiro.userId).listReceived()
      await caller(jiro.userId).requestJoin({ inviteId: invite.id, ...applicant(renewed) })
      // オーナーの画面には、まだ前の公開鍵が出ている
      await expect(caller(owner.userId).approve(await approval(key, jiro))).rejects.toMatchObject({
        message: "E2EE_IDENTITY_CHANGED",
      })
      await caller(owner.userId).approve(await approval(key, renewed))
      expect(await membersOf(groupId)).toContain(jiro.userId)
    })

    it("鍵を示せない人の申し込み・承認は断る", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const [owner] = devices
      const [jiro, other] = [await encrypted.device(), await encrypted.device()]
      const { id: inviteId } = await caller(owner.userId).invite({ groupId, email: emailOf(jiro.userId) })
      await expect(
        caller(jiro.userId).requestJoin({ inviteId, ...applicant(jiro), identityProof: other.identity.proof })
      ).rejects.toMatchObject({ message: "E2EE_IDENTITY_PROOF_INVALID" })
      await caller(jiro.userId).requestJoin({ inviteId, ...applicant(jiro) })
      const input = { ...(await approval(key, jiro)), accessValue: other.identity.proof }
      await expect(caller(owner.userId).approve(input)).rejects.toMatchObject({ message: "E2EE_GROUP_ACCESS_INVALID" })
    })
  })

  describe("鍵の渡し直し", () => {
    /** オーナーが作り直して鍵待ちになり、B と C が鍵を持つグループ */
    async function waitingOwner() {
      const group = await encrypted.encrypted(3)
      const [a, b, c] = group.devices
      for (const member of [b, c]) await encrypted.openApp(member, group.key)
      await runReset(db, a.userId)
      const renewed = await createDevice(db, a.userId, 2)
      await encrypted.identities.registerIdentity(a.userId, await identityInput(renewed))
      return { ...group, a: renewed, b, c }
    }

    it("鍵を持つメンバーならだれでも承認でき、断られてもすぐ申し込み直せる", async () => {
      const { groupId, key, a, b, c } = await waitingOwner()
      await caller(a.userId).requestRekey({ groupId, ...applicant(a) })
      expect(await caller(b.userId).listRequests({ groupId })).toMatchObject([{ userId: a.userId, kind: "rekey" }])
      await caller(b.userId).reject({ groupId, userId: a.userId })
      expect(await requestsOf(groupId)).toEqual([])

      await caller(a.userId).requestRekey({ groupId, ...applicant(a) })
      await caller(c.userId).approve(await approval(key, a))
      expect(await wrapOf(key.keyId, a.userId)).toMatchObject({ sealed: expect.stringMatching(/^g1\./) })
      expect((await membersOf(groupId)).filter((id) => id === a.userId)).toHaveLength(1)
    })

    it("外された人の申し込みは残らず、前に取った申し込みを承認しても戻らない", async () => {
      const { groupId, key, a, b, c } = await waitingOwner()
      await runReset(db, c.userId)
      const renewed = await createDevice(db, c.userId, 2)
      await encrypted.identities.registerIdentity(c.userId, await identityInput(renewed))
      await caller(c.userId).requestRekey({ groupId, ...applicant(renewed) })
      const held = await approval(key, renewed)
      await identity.createCaller({ userId: a.userId } as never).removeMember({ groupId, userId: c.userId })
      await expect(caller(b.userId).approve(held)).rejects.toThrow()
      expect(await requestsOf(groupId)).toEqual([])
      expect(await membersOf(groupId)).not.toContain(c.userId)
    })
  })

  describe("QR コード", () => {
    it("オーナーの QR を読むと承認なしで参加でき、メールの招待と申し込みは残らない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const [owner] = devices
      const jiro = await encrypted.device()
      await requested(owner, groupId, jiro)
      const { secret, lookupValue } = await shownQr(owner, key)
      const opened = await caller(jiro.userId).openQr({ lookupValue })
      expect(opened).toMatchObject({ groupId, keyId: key.keyId, name: expect.stringContaining(`e1.g${key.keyId}`) })
      const { version } = opened.chain[opened.chain.length - 1]
      expect(await openQrWrap(secret, { groupId, keyId: opened.keyId, version }, opened.wrapped)).toEqual(key)
      expect(await membersOf(groupId)).not.toContain(jiro.userId)

      expect(await caller(jiro.userId).joinByQr(await qrJoin(jiro, key, lookupValue))).toEqual({ groupId })
      expect(await membersOf(groupId)).toContain(jiro.userId)
      expect(await wrapOf(key.keyId, jiro.userId)).toMatchObject({ sealed: null, selfWrapped: expect.stringMatching(/^w1\./) })
      expect(await invitesOf(groupId)).toEqual([])
      expect(await caller(owner.userId).listRequests({ groupId })).toEqual([])
    })

    it("期限切れ・作り直した前の QR・閉じた QR・鍵の替わった QR・ない QR は、同じ文で断る", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const [owner] = devices
      const jiro = await encrypted.device()
      const refused = async (lookupValue: string) => {
        const same = { code: "BAD_REQUEST", message: "E2EE_GROUP_QR_INVALID" }
        await expect(caller(jiro.userId).openQr({ lookupValue })).rejects.toMatchObject(same)
        await expect(caller(jiro.userId).joinByQr(await qrJoin(jiro, key, lookupValue))).rejects.toMatchObject(same)
      }
      const first = await shownQr(owner, key)
      const second = await shownQr(owner, key)
      await refused(first.lookupValue)
      await db.update(schema.groupQrInvites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.groupQrInvites.id, second.id))
      await refused(second.lookupValue)
      const third = await shownQr(owner, key)
      await caller(owner.userId).closeQr({ groupId, qrId: third.id })
      await refused(third.lookupValue)
      const fourth = await shownQr(owner, key)
      await encrypted.keys.rotate(owner.userId, (await rotation(key, owner, [])).input)
      await refused(fourth.lookupValue)
      await refused(await deriveQrLookupValue(generateQrSecret()))
      expect(await membersOf(groupId)).toEqual([owner.userId])
    })

    it("メンバーの QR では、新しい人は参加できず、メンバーは鍵を受け取り直せる", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(2)
      const [owner, b] = devices
      await encrypted.openApp(b, key)
      const outsider = await encrypted.device()
      const { lookupValue } = await shownQr(b, key)
      await expect(caller(outsider.userId).joinByQr(await qrJoin(outsider, key, lookupValue))).rejects.toMatchObject({
        message: "E2EE_GROUP_QR_INVALID",
      })
      await db.delete(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.userId, owner.userId))
      await caller(owner.userId).joinByQr(await qrJoin(owner, key, lookupValue))
      expect(await wrapOf(key.keyId, owner.userId)).toMatchObject({ selfWrapped: expect.stringMatching(/^w1\./) })
      expect((await membersOf(groupId)).sort()).toEqual([owner.userId, b.userId].sort())
    })

    it("外された人は、前の招待や QR で戻れない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(2)
      const [owner, b] = devices
      const { lookupValue } = await shownQr(owner, key)
      // メンバーになる前に届いていた招待が残っている場合
      const { emailLookupHash } = await import("@/infrastructure/crypto/emailLookup")
      await db.insert(schema.groupEmailInvites).values({
        id: crypto.randomUUID(), groupId, email: emailOf(b.userId), emailHash: emailLookupHash(emailOf(b.userId))!,
        createdBy: owner.userId, expiresAt: new Date(Date.now() + DAY),
      })
      await identity.createCaller({ userId: owner.userId } as never).removeMember({ groupId, userId: b.userId })
      expect(await caller(b.userId).listReceived()).toEqual([])
      await expect(caller(b.userId).joinByQr(await qrJoin(b, key, lookupValue))).rejects.toMatchObject({
        message: "E2EE_GROUP_QR_INVALID",
      })
      expect(await membersOf(groupId)).toEqual([owner.userId])
    })
  })

  it("期限の切れた招待と、対になる申し込みと、QR を掃除する", async () => {
    const { devices, groupId, key } = await encrypted.encrypted(1)
    const [owner] = devices
    const [jiro, hanako] = [await encrypted.device(), await encrypted.device()]
    await requested(owner, groupId, jiro)
    await requested(owner, groupId, hanako)
    await shownQr(owner, key)
    const { purgeExpiredEmailInvites, purgeExpiredQrInvites } = await import(
      "@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository"
    )
    const past = new Date(Date.now() - 1000)
    const [ofJiro] = (await invitesOf(groupId)).filter((invite) => invite.email === emailOf(jiro.userId))
    await db.update(schema.groupEmailInvites).set({ expiresAt: past }).where(eq(schema.groupEmailInvites.id, ofJiro.id))
    await db.update(schema.groupQrInvites).set({ expiresAt: past }).where(eq(schema.groupQrInvites.groupId, groupId))
    await purgeExpiredEmailInvites(db, new Date())
    await purgeExpiredQrInvites(db, new Date())
    expect((await invitesOf(groupId)).map((invite) => invite.email)).toEqual([emailOf(hanako.userId)])
    expect((await requestsOf(groupId)).map((request) => request.userId)).toEqual([hanako.userId])
    expect(await db.select().from(schema.groupQrInvites).where(eq(schema.groupQrInvites.groupId, groupId))).toEqual([])
  })
})
