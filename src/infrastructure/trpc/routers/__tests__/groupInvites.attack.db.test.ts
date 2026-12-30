// @vitest-environment node
import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import {
  deriveQrLookupValue,
  generateGroupKey,
  generateQrSecret,
  hashSecretValue,
  memberProof,
  sealGroupKey,
  wrapForQr,
  wrapForSelf,
  type GroupKey,
} from "@/modules/e2ee/domain/crypto"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { accessOf, applicant, rotation, runReset, startInput, type TestDevice } from "@/test/groupKeyDevice"

/**
 * 暗号化したグループの招待・参加・退出・削除（#300 の 1.6・1.7）を、同時実行と認可の面から壊しにいく。メールは送らない
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const sendMail = vi.hoisted(() => vi.fn())
// 開発用の db は接続が 1 本で、トランザクションが直列になる。同時実行を本当に重ねるため、10 本にする
vi.mock("@/infrastructure/db/drizzle/client", async () => {
  const postgres = (await import("postgres")).default
  const { drizzle } = await import("drizzle-orm/postgres-js")
  const schema = await import("@/infrastructure/db/drizzle/schema")
  const url = process.env.DB_TEST_URL ?? "postgresql://dummy:dummy@localhost:5432/dummy"
  return { db: drizzle(postgres(url, { max: 10, prepare: false, onnotice: () => {} }), { schema }) }
})
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/groupInviteMail", () => ({ sendGroupInviteMail: sendMail }))

const emailOf = (userId: string) => `${userId}@example.com`
const ROUNDS = 6

/** 失敗は、決まった符号の応答だけ。デッドロックや DB のエラーがそのまま出ていない */
function expectOnlyKnownFailures(results: PromiseSettledResult<unknown>[]) {
  for (const result of results) {
    if (result.status !== "rejected") continue
    const error = result.reason as { message?: string; cause?: { code?: string } }
    expect(`${error.message} ${error.cause?.code ?? ""}`).toMatch(/^(E2EE_[A-Z_]+|招待コード|グループの|オーナー|メンバー|既に)/)
  }
}

describe.skipIf(!TEST_DB_URL)("暗号化したグループの招待と退出への攻撃（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let router: typeof import("../groupInvites").groupInvitesRouter
  let identity: typeof import("../identity").identityRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    router = (await import("../groupInvites")).groupInvitesRouter
    identity = (await import("../identity")).identityRouter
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
  const groups = (userId: string) => identity.createCaller({ userId, clientIp: "203.0.113.9" } as never)
  const groupOf = async (id: string) => (await db.select().from(schema.groups).where(eq(schema.groups.id, id)))[0]
  const membersOf = async (groupId: string) =>
    (await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, groupId))).map((m) => m.userId)
  const wrapsOf = (userId: string) =>
    db.select().from(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.userId, userId))
  const requestsOf = (groupId: string) =>
    db.select().from(schema.groupJoinRequests).where(eq(schema.groupJoinRequests.groupId, groupId))
  const invitesOf = (groupId: string) =>
    db.select().from(schema.groupEmailInvites).where(eq(schema.groupEmailInvites.groupId, groupId))
  const qrsOf = (groupId: string) =>
    db.select().from(schema.groupQrInvites).where(eq(schema.groupQrInvites.groupId, groupId))

  async function requested(owner: TestDevice, groupId: string, who: TestDevice): Promise<string> {
    await caller(owner.userId).invite({ groupId, email: emailOf(who.userId) })
    const invite = (await caller(who.userId).listReceived())[0]
    await caller(who.userId).requestJoin({ inviteId: invite.id, ...applicant(who) })
    return invite.id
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

  async function qrInput(key: GroupKey) {
    const secret = generateQrSecret()
    const lookupValue = await deriveQrLookupValue(secret)
    const input = {
      ...(await accessOf(key)),
      lookupHash: await hashSecretValue(lookupValue),
      wrapped: await wrapForQr(secret, key),
    }
    return { lookupValue, input }
  }

  async function shownQr(by: TestDevice, key: GroupKey) {
    const { lookupValue, input } = await qrInput(key)
    return { lookupValue, ...(await caller(by.userId).createQr(input)) }
  }

  async function qrJoin(who: TestDevice, key: GroupKey, lookupValue: string) {
    return {
      lookupValue,
      ...applicant(who),
      selfWrapped: await wrapForSelf(who.dataKey, who.userId, key),
      memberProof: await memberProof(key, who.userId, who.identity.publicKey),
    }
  }

  /** 全員がアプリを開いた、切り替え済みのグループ */
  async function opened(count: number) {
    const group = await encrypted.encrypted(count)
    for (const member of group.devices.slice(1)) await encrypted.openApp(member, group.key)
    return group
  }

  /** ほかの接続でグループの行をつかんだまま work を始め、全員がロックを待ってから放す（重なりを確実に作る） */
  async function whileGroupLocked(groupId: string, work: () => Promise<unknown>[]) {
    let release!: () => void
    let locked!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    const acquired = new Promise<void>((resolve) => (locked = resolve))
    const holder = db.transaction(async (tx) => {
      await tx.select({ id: schema.groups.id }).from(schema.groups).where(eq(schema.groups.id, groupId)).for("update")
      locked()
      await released
    })
    await acquired
    const works = work()
    const results = Promise.allSettled(works)
    await waitUntilBlocked(works).finally(release)
    await holder
    return results
  }

  describe("同時実行", () => {
    it("鍵を持つ 2 人の退出が、グループの行を待って並んでも、後の 1 人は断られる", async () => {
      const { devices, groupId } = await opened(3)
      const [a, b, c] = devices
      await runReset(db, a.userId)
      const results = await whileGroupLocked(groupId, () => [
        groups(b.userId).removeMember({ groupId, userId: b.userId }),
        groups(c.userId).removeMember({ groupId, userId: c.userId }),
      ])
      expectOnlyKnownFailures(results)
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    })

    it("19 件ある招待の枠を、行の待ちの後の 2 件が取り合っても、20 件を超えない", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const owner = caller(devices[0].userId)
      for (let i = 0; i < 19; i++) await owner.invite({ groupId, email: `w${i}-${groupId}@example.com` })
      const results = await whileGroupLocked(groupId, () =>
        ["x", "y", "z"].map((name) => owner.invite({ groupId, email: `${name}-${groupId}@example.com` }))
      )
      expectOnlyKnownFailures(results)
      expect(await invitesOf(groupId)).toHaveLength(20)
    })

    it("同じ申し込みを同時に何度承認しても、メンバーは 1 人で、当たるのは 1 つ", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const jiro = await encrypted.device()
      await requested(devices[0], groupId, jiro)
      const input = await approval(key, jiro)
      const results = await Promise.allSettled([1, 2, 3].map(() => caller(devices[0].userId).approve(input)))
      expectOnlyKnownFailures(results)
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
      expect((await membersOf(groupId)).filter((id) => id === jiro.userId)).toHaveLength(1)
    })

    it("承認と断りが重なったら、片方だけが当たる", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { devices, groupId, key } = await encrypted.encrypted(1)
        const jiro = await encrypted.device()
        await requested(devices[0], groupId, jiro)
        const input = await approval(key, jiro)
        const results = await Promise.allSettled([
          caller(devices[0].userId).approve(input),
          caller(devices[0].userId).reject({ groupId, userId: jiro.userId }),
        ])
        expectOnlyKnownFailures(results)
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        expect((await membersOf(groupId)).includes(jiro.userId)).toBe(results[0].status === "fulfilled")
        expect((await wrapsOf(jiro.userId)).length).toBe(results[0].status === "fulfilled" ? 1 : 0)
      }
    })

    it("承認と、招待の取り消し・本人の辞退が重なっても、招待も申し込みも残らない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { devices, groupId, key } = await encrypted.encrypted(1)
        const jiro = await encrypted.device()
        const inviteId = await requested(devices[0], groupId, jiro)
        const input = await approval(key, jiro)
        const results = await Promise.allSettled([
          caller(devices[0].userId).approve(input),
          i % 2 ? caller(jiro.userId).decline({ inviteId }) : caller(devices[0].userId).cancel({ groupId, inviteId }),
        ])
        expectOnlyKnownFailures(results)
        expect((await membersOf(groupId)).includes(jiro.userId)).toBe(results[0].status === "fulfilled")
        expect(await requestsOf(groupId)).toEqual([])
        expect(await invitesOf(groupId)).toEqual([])
      }
    })

    it("承認と、申し込んだ人の作り直しが重なっても、開けない包みは残らない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { devices, groupId, key } = await encrypted.encrypted(1)
        const jiro = await encrypted.device()
        await requested(devices[0], groupId, jiro)
        const input = await approval(key, jiro)
        const results = await Promise.allSettled([caller(devices[0].userId).approve(input), runReset(db, jiro.userId)])
        expectOnlyKnownFailures(results)
        expect(results[1].status).toBe("fulfilled")
        expect(await wrapsOf(jiro.userId)).toEqual([])
        expect(await requestsOf(groupId)).toEqual([])
      }
    })

    it("承認と鍵の入れ替えが重なったら、両方は当たらず、今の鍵の包みのないメンバーは増えない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { devices, groupId, key } = await encrypted.encrypted(1)
        const [owner] = devices
        const jiro = await encrypted.device()
        await requested(owner, groupId, jiro)
        const input = await approval(key, jiro)
        const { input: rotate } = await rotation(key, owner, [])
        const results = await Promise.allSettled([
          caller(owner.userId).approve(input),
          encrypted.keys.rotate(owner.userId, rotate),
        ])
        expectOnlyKnownFailures(results)
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        const current = (await groupOf(groupId)).currentKeyId
        for (const member of await membersOf(groupId)) {
          expect((await wrapsOf(member)).some((wrap) => wrap.keyId === current)).toBe(true)
        }
      }
    })

    it("渡し直しの承認と、承認する人を外すのが重なっても、外れた後の承認は当たらない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { devices, groupId, key } = await opened(3)
        const [a, b, c] = devices
        await caller(c.userId).requestRekey({ groupId, ...applicant(c) })
        const input = await approval(key, c)
        const results = await Promise.allSettled([
          caller(b.userId).approve(input),
          groups(a.userId).removeMember({ groupId, userId: b.userId }),
        ])
        expectOnlyKnownFailures(results)
        expect(results[1].status).toBe("fulfilled")
        expect(await membersOf(groupId)).not.toContain(b.userId)
        expect(await wrapsOf(b.userId)).toEqual([])
      }
    })

    it("鍵を持つ最後の 2 人が同時に抜けても、片方は残る", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { devices, groupId } = await (async () => {
          const group = await encrypted.encrypted(3)
          await encrypted.openApp(group.devices[1], group.key)
          await encrypted.openApp(group.devices[2], group.key)
          return group
        })()
        const [a, b, c] = devices
        await runReset(db, a.userId)
        const results = await Promise.allSettled([
          groups(b.userId).removeMember({ groupId, userId: b.userId }),
          i % 2
            ? groups(a.userId).removeMember({ groupId, userId: c.userId })
            : groups(c.userId).removeMember({ groupId, userId: c.userId }),
        ])
        expectOnlyKnownFailures(results)
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        const holders = (await membersOf(groupId)).filter((id) => id === b.userId || id === c.userId)
        expect(holders).toHaveLength(1)
        expect((await wrapsOf(holders[0])).length).toBeGreaterThan(0)
      }
    })

    it("QR の参加と、閉じる・鍵の入れ替え・別の人を外すのが重なっても、鍵の包みのないメンバーはできない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { devices, groupId, key } = await opened(2)
        const [owner, b] = devices
        const jiro = await encrypted.device()
        const qr = await shownQr(owner, key)
        const join = await qrJoin(jiro, key, qr.lookupValue)
        const other =
          i % 3 === 0
            ? caller(owner.userId).closeQr({ groupId, qrId: qr.id })
            : i % 3 === 1
              ? encrypted.keys.rotate(owner.userId, (await rotation(key, owner, [b])).input)
              : groups(owner.userId).removeMember({ groupId, userId: b.userId })
        const results = await Promise.allSettled([caller(jiro.userId).joinByQr(join), other])
        expectOnlyKnownFailures(results)
        const joined = (await membersOf(groupId)).includes(jiro.userId)
        expect(joined).toBe(results[0].status === "fulfilled")
        const current = (await groupOf(groupId)).currentKeyId
        expect((await wrapsOf(jiro.userId)).some((wrap) => wrap.keyId === current)).toBe(joined)
      }
    })

    it("同じ人が同じ QR で同時に参加しても、メンバーは 1 人", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const jiro = await encrypted.device()
      const { lookupValue } = await shownQr(devices[0], key)
      const join = await qrJoin(jiro, key, lookupValue)
      const results = await Promise.allSettled([1, 2, 3].map(() => caller(jiro.userId).joinByQr(join)))
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"])
      expect((await membersOf(groupId)).filter((id) => id === jiro.userId)).toHaveLength(1)
    })

    it("同時に QR を作っても、有効なものは 1 つ", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const inputs = await Promise.all([1, 2, 3, 4].map(() => qrInput(key)))
      await Promise.all(inputs.map(({ input }) => caller(devices[0].userId).createQr(input)))
      expect(await qrsOf(groupId)).toHaveLength(1)
    })

    it("同時に招待しても、有効な招待は 20 件を超えない", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const results = await Promise.allSettled(
        Array.from({ length: 28 }, (_, i) =>
          caller(devices[0].userId).invite({ groupId, email: `limit-${i}-${groupId}@example.com` })
        )
      )
      expectOnlyKnownFailures(results)
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(20)
      expect(await invitesOf(groupId)).toHaveLength(20)
      expect(sendMail).toHaveBeenCalledTimes(20)
    })

    it("コードでの参加と切り替えの開始が重なっても、切り替えたグループに鍵のないメンバーはできない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const owner = await encrypted.device()
        const groupId = await fixture.group(owner.userId)
        const joiner = await encrypted.device()
        const key = generateGroupKey(groupId, 1)
        const start = await startInput(key, owner, [])
        // 前の版が作ったグループのように、使えるコードを DB に直接入れる
        const inviteCode = groupId.slice(0, 8).toUpperCase()
        await db.execute(sql`UPDATE groups SET invite_code = ${inviteCode} WHERE id = ${groupId}`)
        const results = await Promise.allSettled([
          groups(joiner.userId).joinByInviteCode({ inviteCode }),
          encrypted.keys.start(owner.userId, start),
        ])
        expectOnlyKnownFailures(results)
        // コードでは参加できなくなったので（#438）、いつも切り替えだけが通る
        expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"])
        expect((await groupOf(groupId)).encryptionStartedAt).not.toBeNull()
        expect(await membersOf(groupId)).toEqual([owner.userId])
      }
    })

    it("グループの削除と、承認・QR の参加が重なっても、止まらず、消えたグループのメンバー・招待・QR は残らない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { devices, groupId, key } = await encrypted.encrypted(1)
        const [owner] = devices
        const [jiro, hanako] = [await encrypted.device(), await encrypted.device()]
        await requested(owner, groupId, jiro)
        const { lookupValue } = await shownQr(owner, key)
        const approve = await approval(key, jiro)
        const join = await qrJoin(hanako, key, lookupValue)
        const results = await Promise.allSettled([
          groups(owner.userId).deleteGroup({ id: groupId }),
          caller(owner.userId).approve(approve),
          caller(hanako.userId).joinByQr(join),
        ])
        expectOnlyKnownFailures(results)
        expect(results[0].status).toBe("fulfilled")
        expect(await groupOf(groupId)).toBeUndefined()
        expect(await membersOf(groupId)).toEqual([])
        expect(await invitesOf(groupId)).toEqual([])
        expect(await requestsOf(groupId)).toEqual([])
        expect(await qrsOf(groupId)).toEqual([])
      }
    })

    it("招待・承認・退出・削除をまとめて流しても、デッドロックにならない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { devices, groupId, key } = await opened(3)
        const [a, b, c] = devices
        const [jiro, hanako] = [await encrypted.device(), await encrypted.device()]
        const inviteId = await requested(a, groupId, jiro)
        await caller(c.userId).requestRekey({ groupId, ...applicant(c) })
        const { lookupValue } = await shownQr(a, key)
        const approveJiro = await approval(key, jiro)
        const approveC = await approval(key, c)
        const joinHanako = await qrJoin(hanako, key, lookupValue)
        const work = [
          caller(a.userId).approve(approveJiro),
          caller(b.userId).approve(approveC),
          caller(hanako.userId).joinByQr(joinHanako),
          groups(b.userId).removeMember({ groupId, userId: b.userId }),
          caller(a.userId).cancel({ groupId, inviteId }),
          runReset(db, c.userId),
          groups(a.userId).deleteGroup({ id: groupId, confirmDataLoss: true }),
        ]
        expectOnlyKnownFailures(await Promise.allSettled(work))
      }
    })
  })

  describe("認可", () => {
    it("入れ替え待ちの間は、前に出した QR でメンバーも鍵を受け取り直せない", async () => {
      const { devices, groupId, key } = await opened(2)
      const [owner] = devices
      const { lookupValue } = await shownQr(owner, key)
      await db.update(schema.groups).set({ rotationNeededAt: new Date() }).where(eq(schema.groups.id, groupId))
      await expect(caller(owner.userId).openQr({ lookupValue })).rejects.toMatchObject({
        message: "E2EE_GROUP_QR_INVALID",
      })
    })

    it("メンバーでない人・外された人は、どの手続きも使えず、何も変わらない", async () => {
      const { devices, groupId, key } = await opened(3)
      const [owner, removed, applied] = devices
      await groups(owner.userId).removeMember({ groupId, userId: removed.userId })
      const { input: rotate } = await rotation(key, owner, [applied])
      await encrypted.keys.rotate(owner.userId, rotate)
      await caller(applied.userId).requestRekey({ groupId, ...applicant(applied) })
      const outsider = await encrypted.device()
      const qr = await qrInput(key)
      for (const who of [removed, outsider]) {
        const api = caller(who.userId)
        const member = { message: "E2EE_GROUP_NOT_MEMBER" }
        await expect(api.invite({ groupId, email: "x@example.com" })).rejects.toMatchObject(member)
        await expect(api.list({ groupId })).rejects.toMatchObject({ message: "E2EE_GROUP_NOT_OWNER" })
        await expect(api.cancel({ groupId, inviteId: crypto.randomUUID() })).rejects.toMatchObject(member)
        await expect(api.requestRekey({ groupId, ...applicant(who) })).rejects.toMatchObject(member)
        expect(await api.listRequests({ groupId })).toEqual([])
        await expect(api.approve(await approval(key, applied))).rejects.toMatchObject(member)
        await expect(api.reject({ groupId, userId: applied.userId })).rejects.toMatchObject(member)
        await expect(api.createQr(qr.input)).rejects.toMatchObject(member)
        await expect(api.closeQr({ groupId, qrId: crypto.randomUUID() })).rejects.toMatchObject(member)
      }
      expect((await requestsOf(groupId)).map((r) => r.userId)).toEqual([applied.userId])
      expect(sendMail).not.toHaveBeenCalled()
    })

    it("ほかのグループの inviteId・qrId・userId を混ぜても、そのグループのものは変わらない", async () => {
      const mine = await encrypted.encrypted(1)
      const theirs = await encrypted.encrypted(1)
      const [me] = mine.devices
      const [other] = theirs.devices
      const jiro = await encrypted.device()
      const inviteId = await requested(other, theirs.groupId, jiro)
      const qr = await shownQr(other, theirs.key)

      await caller(me.userId).cancel({ groupId: mine.groupId, inviteId })
      await caller(me.userId).closeQr({ groupId: mine.groupId, qrId: qr.id })
      await expect(caller(me.userId).reject({ groupId: mine.groupId, userId: jiro.userId })).rejects.toMatchObject({
        message: "E2EE_GROUP_REQUEST_NOT_FOUND",
      })
      await expect(caller(me.userId).approve(await approval(mine.key, jiro))).rejects.toMatchObject({
        message: "E2EE_GROUP_REQUEST_NOT_FOUND",
      })
      // 自分のグループの ID に、ほかのグループの鍵の証しを添える
      await expect(
        caller(me.userId).createQr({ ...(await qrInput(theirs.key)).input, groupId: mine.groupId })
      ).rejects.toMatchObject({ message: "E2EE_GROUP_KEY_OUTDATED" })

      expect(await invitesOf(theirs.groupId)).toHaveLength(1)
      expect(await requestsOf(theirs.groupId)).toHaveLength(1)
      expect((await qrsOf(theirs.groupId)).map((row) => row.id)).toEqual([qr.id])
    })

    it("ほかのグループの QR の照合の値と同じハッシュでは作れず、どちらの前の QR も残る", async () => {
      const mine = await encrypted.encrypted(1)
      const theirs = await encrypted.encrypted(1)
      const before = await shownQr(mine.devices[0], mine.key)
      const target = await qrInput(theirs.key)
      await caller(theirs.devices[0].userId).createQr(target.input)
      await expect(
        caller(mine.devices[0].userId).createQr({ ...(await qrInput(mine.key)).input, lookupHash: target.input.lookupHash })
      ).rejects.toMatchObject({ message: "E2EE_GROUP_QR_INVALID" })
      expect((await qrsOf(mine.groupId)).map((row) => row.id)).toEqual([before.id])
      expect(await qrsOf(theirs.groupId)).toHaveLength(1)
    })

    it("オーナーでないメンバーは、ほかの人の QR を閉じられず、参加の申し込みを断れない", async () => {
      const { devices, groupId, key } = await opened(2)
      const [owner, member] = devices
      const jiro = await encrypted.device()
      await requested(owner, groupId, jiro)
      const qr = await shownQr(owner, key)
      await caller(member.userId).closeQr({ groupId, qrId: qr.id })
      expect(await qrsOf(groupId)).toHaveLength(1)
      await expect(caller(member.userId).reject({ groupId, userId: jiro.userId })).rejects.toMatchObject({
        message: "E2EE_GROUP_REQUEST_NOT_FOUND",
      })
      await expect(caller(member.userId).cancel({ groupId, inviteId: crypto.randomUUID() })).rejects.toMatchObject({
        message: "E2EE_GROUP_NOT_OWNER",
      })
      expect(await requestsOf(groupId)).toHaveLength(1)
    })

    it("画面の利用者がセッションと違えば、全部の手続きを断る", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const [owner] = devices
      const api = caller(owner.userId)
      const expectedUserId = crypto.randomUUID()
      const x = { expectedUserId }
      const id = crypto.randomUUID()
      const approve = await approval(key, owner)
      const qr = await qrInput(key)
      const join = await qrJoin(owner, key, qr.lookupValue)
      const calls = [
        () => api.invite({ groupId, email: "x@example.com", ...x }),
        () => api.list({ groupId, ...x }),
        () => api.cancel({ groupId, inviteId: id, ...x }),
        () => api.listReceived(x),
        () => api.requestJoin({ inviteId: id, ...applicant(owner), ...x }),
        () => api.decline({ inviteId: id, ...x }),
        () => api.requestRekey({ groupId, ...applicant(owner), ...x }),
        () => api.listRequests({ groupId, ...x }),
        () => api.approve({ ...approve, ...x }),
        () => api.reject({ groupId, userId: id, ...x }),
        () => api.createQr({ ...qr.input, ...x }),
        () => api.closeQr({ groupId, qrId: id, ...x }),
        () => api.openQr({ lookupValue: qr.lookupValue, ...x }),
        () => api.joinByQr({ ...join, ...x }),
      ]
      for (const call of calls) await expect(call()).rejects.toMatchObject({ message: "SESSION_USER_CHANGED" })
      expect(sendMail).not.toHaveBeenCalled()
    })

    it("断りの応答に、アドレス・本人の値・通行の値・QR の値は出ず、QR の秘密は受け取らない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const [owner] = devices
      const outsider = await encrypted.device()
      const { lookupValue } = await qrInput(key)
      const access = await accessOf(key)
      const email = `secret-${groupId}@example.com`
      const secrets = [email, outsider.identity.proof, access.accessValue, lookupValue]
      const api = caller(outsider.userId)
      const log = vi.spyOn(console, "error")
      // 入力は先に用意する。呼び出しを始めた後に await すると、その間に断られたものが未処理の失敗になる
      const approveInput = { ...(await approval(key, owner)), accessValue: access.accessValue }
      const joinInput = await qrJoin(outsider, key, lookupValue)
      const errors = await Promise.all(
        [
          api.invite({ groupId, email }),
          api.approve(approveInput),
          api.openQr({ lookupValue }),
          api.joinByQr(joinInput),
          api.openQr({ lookupValue, secret: "s" } as never),
        ].map((call) => call.then(() => null, (error: Error) => `${error.message}`))
      )
      for (const message of errors) {
        expect(message).not.toBeNull()
        for (const secret of secrets) expect(message).not.toContain(secret)
      }
      expect(errors[4]).toContain("secret")
      expect(JSON.stringify(log.mock.calls)).not.toContain(email)
      log.mockRestore()
    })

    it("届いた招待には、グループの ID・名前・招待先のアドレスが入らない", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const jiro = await encrypted.device()
      await caller(devices[0].userId).invite({ groupId, email: emailOf(jiro.userId) })
      const [received] = await caller(jiro.userId).listReceived()
      // agentsOn は、参加の前に見せる、外部のエージェントを使えるグループか（#428 の design）。真偽だけを返す
      expect(Object.keys(received).sort()).toEqual(["agentsOn", "expiresAt", "id", "inviterName", "requested"])
      expect(received.agentsOn).toBe(false)
    })

    it("申し込みは 7 日を過ぎると、招待が有効でも承認も一覧もできない", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(1)
      const [owner] = devices
      const jiro = await encrypted.device()
      await requested(owner, groupId, jiro)
      await db
        .update(schema.groupJoinRequests)
        .set({ requestedAt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 - 1000) })
        .where(eq(schema.groupJoinRequests.groupId, groupId))
      expect(await caller(owner.userId).listRequests({ groupId })).toEqual([])
      await expect(caller(owner.userId).approve(await approval(key, jiro))).rejects.toMatchObject({
        message: "E2EE_GROUP_REQUEST_NOT_FOUND",
      })
      expect((await caller(jiro.userId).listReceived())[0]).toMatchObject({ requested: false })
    })

    it("入れ替え待ちの間は、承認も QR の作成もできない", async () => {
      const { devices, groupId, key } = await opened(2)
      const [owner, b] = devices
      const jiro = await encrypted.device()
      await requested(owner, groupId, jiro)
      await groups(b.userId).removeMember({ groupId, userId: b.userId })
      const outdated = { message: "E2EE_GROUP_KEY_OUTDATED" }
      await expect(caller(owner.userId).approve(await approval(key, jiro))).rejects.toMatchObject(outdated)
      await expect(caller(owner.userId).createQr((await qrInput(key)).input)).rejects.toMatchObject(outdated)
      expect(await membersOf(groupId)).toEqual([owner.userId])
    })
  })
})
