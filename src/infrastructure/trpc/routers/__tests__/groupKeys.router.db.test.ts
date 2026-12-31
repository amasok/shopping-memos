// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { generateGroupKey, openSelfWrap, toBase64Url } from "@/modules/e2ee/domain/crypto"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { accessOf, createDevice, distribution, identityInput, rotation, runReset } from "@/test/groupKeyDevice"

/**
 * グループの鍵の API（#300 の 1.4）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

const WRONG = toBase64Url(new Uint8Array(32).fill(9))

describe.skipIf(!TEST_DB_URL)("groupKeys ルーター（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let groupKeysRouter: typeof import("../groupKeys").groupKeysRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let groups: ReturnType<typeof createEncryptedGroups>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    groupKeysRouter = (await import("../groupKeys")).groupKeysRouter
    fixture = createE2eeFixture(db)
    groups = createEncryptedGroups(db, fixture)
  })

  beforeEach(() => resetRateLimiters())
  afterAll(async () => {
    await fixture?.cleanup()
  })

  const caller = (userId: string) => groupKeysRouter.createCaller({ userId })
  const groupOf = async (id: string) => (await db.select().from(schema.groups).where(eq(schema.groups.id, id)))[0]
  const keysOf = (groupId: string) =>
    db.select().from(schema.e2eeGroupKeys).where(eq(schema.e2eeGroupKeys.groupId, groupId))
  const wrapsOf = (keyId: string) =>
    db.select().from(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.keyId, keyId))
  const identityOf = async (userId: string) =>
    (await db.select().from(schema.e2eeIdentityKeys).where(eq(schema.e2eeIdentityKeys.userId, userId)))[0]
  const keySetOf = async (userId: string) =>
    (await db.select().from(schema.e2eeKeySets).where(eq(schema.e2eeKeySets.userId, userId)))[0]
  const removeMember = (userId: string) => db.delete(schema.groupMembers).where(eq(schema.groupMembers.userId, userId))

  describe("registerIdentity", () => {
    it("authKey を示した人の公開鍵だけを登録し、同じものの送り直しは成功する", async () => {
      const mine = await createDevice(db, await fixture.user("ready"))
      const input = await identityInput(mine)
      await expect(caller(mine.userId).registerIdentity({ ...input, authKey: WRONG })).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "E2EE_AUTH_KEY_INVALID",
      })
      expect(await identityOf(mine.userId)).toBeUndefined()

      const registered = { publicKey: mine.identity.publicKey }
      expect(await caller(mine.userId).registerIdentity(input)).toEqual(registered)
      expect(await caller(mine.userId).registerIdentity(input)).toEqual(registered)
      expect(await identityOf(mine.userId)).toMatchObject({ generation: 1, ...registered, proofHash: input.proofHash })
    })

    it("鍵の組のない人・世代の違う登録・P-256 の点でない公開鍵は断る", async () => {
      const noKeys = await createDevice(db, await fixture.user())
      await expect(caller(noKeys.userId).registerIdentity(await identityInput(noKeys))).rejects.toMatchObject({
        message: "E2EE_NO_KEYS",
      })
      const mine = await createDevice(db, await fixture.user("ready"))
      await expect(
        caller(mine.userId).registerIdentity(await identityInput(mine, { generation: 2 }))
      ).rejects.toMatchObject({ message: "E2EE_KEY_OUTDATED" })
      const notOnCurve = toBase64Url(new Uint8Array(65).fill(1).fill(4, 0, 1))
      await expect(
        caller(mine.userId).registerIdentity(await identityInput(mine, { publicKey: notOnCurve }))
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "E2EE_PUBLIC_KEY_INVALID" })
      expect(await identityOf(mine.userId)).toBeUndefined()
    })

    it("ほかの端末が先に登録していたら断り、見たうえでの登録し直しは、自分の鍵の証しを新しくして sealed を外す", async () => {
      const { devices, key, groupId } = await groups.encrypted(2)
      const [holder, sealedOnly] = devices
      for (const old of devices) {
        const again = await createDevice(db, old.userId)
        await expect(caller(old.userId).registerIdentity(await identityInput(again))).rejects.toMatchObject({
          code: "CONFLICT",
          message: "E2EE_IDENTITY_CHANGED",
        })
        const { self } = await distribution(key, again, [])
        await caller(old.userId).registerIdentity(
          await identityInput(again, {
            previousPublicKey: old.identity.publicKey,
            memberProofs: [{ keyId: key.keyId, memberProof: self.memberProof }],
          })
        )
        expect((await identityOf(old.userId)).publicKey).toBe(again.identity.publicKey)
        if (old === holder) {
          expect((await wrapsOf(key.keyId)).find((w) => w.userId === old.userId)).toMatchObject({
            sealed: null,
            memberProof: self.memberProof,
          })
        }
      }
      // self のない包みは、前の公開鍵では開けないので消える（鍵待ちになる）
      expect((await wrapsOf(key.keyId)).map((w) => w.userId)).toEqual([holder.userId])
      const { members } = await caller(holder.userId).getState({ groupId })
      expect(members.find((m) => m.userId === sealedOnly.userId)).toMatchObject({ hasWrap: false, holdsKey: false })
    })
  })

  describe("getState・listMyWraps", () => {
    it("メンバーでない人は包みも公開鍵も読めない。グループがないときと同じ応答になる", async () => {
      const { groupId, key } = await groups.encrypted(2)
      const outsider = await groups.device()
      const denied = { code: "FORBIDDEN", message: "E2EE_GROUP_NOT_MEMBER" }
      await expect(caller(outsider.userId).getState({ groupId })).rejects.toMatchObject(denied)
      await expect(caller(outsider.userId).getState({ groupId: crypto.randomUUID() })).rejects.toMatchObject(denied)
      // 正しい通行の値を知っていても、メンバーでなければ断る
      const { selfWrapped } = (await distribution(key, outsider, [])).self
      const save = { ...(await accessOf(key)), generation: 1, selfWrapped }
      await expect(caller(outsider.userId).saveSelfWrap(save)).rejects.toMatchObject(denied)
      expect((await caller(outsider.userId).listMyWraps()).groups).toEqual([])
    })

    it("メンバーには、本人の包みと鎖だけと、全員の公開鍵・証し・鍵の持ち方を返す", async () => {
      const { devices, groupId, key } = await groups.encrypted(2)
      const [a, b] = devices
      const stateOfB = await caller(b.userId).getState({ groupId })
      expect(stateOfB).toMatchObject({
        state: "encrypted",
        currentKeyId: key.keyId,
        rotationNeeded: false,
        chain: [{ keyId: key.keyId, version: 1, previousWrapped: null, selfWrapped: null }],
      })
      expect(stateOfB.chain[0].sealed).toMatch(/^g1\./)
      const byUser = new Map(stateOfB.members.map((m) => [m.userId, m]))
      expect(byUser.get(a.userId)).toMatchObject({ publicKey: a.identity.publicKey, hasWrap: true, holdsKey: true })
      expect(byUser.get(b.userId)).toMatchObject({ publicKey: b.identity.publicKey, hasWrap: true, holdsKey: false })
      // A の包みは B に返さない
      const wrapOfA = (await wrapsOf(key.keyId)).find((w) => w.userId === a.userId)!
      expect(JSON.stringify(stateOfB)).not.toContain(wrapOfA.selfWrapped)
    })

    it("グループを消した後も、本人の包みと鎖を返す", async () => {
      const { devices, groupId, key } = await groups.encrypted(1)
      const { next, input } = await rotation(key, devices[0], [])
      await caller(devices[0].userId).rotate(input)
      await db.delete(schema.groups).where(eq(schema.groups.id, groupId))
      const { identity, groups: wraps } = await caller(devices[0].userId).listMyWraps()
      expect(identity).toEqual({
        generation: 1,
        publicKey: devices[0].identity.publicKey,
        wrappedPrivateKey: devices[0].identity.wrappedPrivateKey,
      })
      expect(wraps).toEqual([{ groupId, chain: [expect.objectContaining({ version: 1 }), expect.objectContaining({ version: 2 })] }])
      const newest = wraps[0].chain[1]
      const opened = await openSelfWrap(devices[0].dataKey, devices[0].userId, next, newest.selfWrapped!)
      expect(toBase64Url(opened.raw)).toBe(toBase64Url(next.raw))
    })

    it("抜けた後の版の鍵は、包みにも鎖にも入らない", async () => {
      const { devices, groupId, key } = await groups.encrypted(2)
      const [a, b] = devices
      await removeMember(b.userId)
      const { input } = await rotation(key, a, [])
      await caller(a.userId).rotate(input)
      expect(await keysOf(groupId)).toHaveLength(2)
      expect((await caller(b.userId).listMyWraps()).groups).toEqual([
        { groupId, chain: [expect.objectContaining({ keyId: key.keyId, version: 1 })] },
      ])
    })
  })

  describe("rotate", () => {
    it("鍵を持つことを示せない要求は断られ、鍵は変わらない", async () => {
      const { devices, groupId, key } = await groups.encrypted(2)
      const [a, b] = devices
      const { input } = await rotation(key, a, [b])
      const denied = { code: "FORBIDDEN", message: "E2EE_GROUP_ACCESS_INVALID" }
      const access = { ...(await accessOf(key)), accessValue: WRONG }
      await expect(caller(a.userId).rotate({ ...input, accessValue: WRONG })).rejects.toMatchObject(denied)
      const { selfWrapped, publicKey, memberProof } = input.self
      await expect(caller(b.userId).saveSelfWrap({ ...access, generation: 1, selfWrapped })).rejects.toMatchObject(denied)
      await expect(
        caller(b.userId).rewrapAfterReset({ ...access, publicKey, selfWrapped, memberProof })
      ).rejects.toMatchObject(denied)
      expect((await groupOf(groupId)).currentKeyId).toBe(key.keyId)
      expect(await keysOf(groupId)).toHaveLength(1)
    })

    it("残ったメンバーとちょうど同じ相手に渡したときだけ替わり、入れ替えの印と QR の招待が消える", async () => {
      const { devices, groupId, key } = await groups.encrypted(3)
      const [a, b, c] = devices
      await removeMember(c.userId)
      await db.update(schema.groups).set({ rotationNeededAt: new Date() }).where(eq(schema.groups.id, groupId))
      await db.insert(schema.groupQrInvites).values({
        id: crypto.randomUUID(), groupId, lookupHash: crypto.randomUUID(), keyId: key.keyId, wrapped: "w1.x",
        createdBy: a.userId, expiresAt: new Date(Date.now() + 60_000),
      })
      const changed = { code: "CONFLICT", message: "E2EE_GROUP_MEMBERS_CHANGED" }
      for (const [others, excluded] of [
        [[], []],
        [[b, c], []],
        [[b], [c.userId]],
        [[b], [b.userId]],
        [[{ userId: b.userId, identity: c.identity }], []],
      ] as const) {
        const { input } = await rotation(key, a, [...others], [...excluded])
        await expect(caller(a.userId).rotate(input)).rejects.toMatchObject(changed)
      }
      const { next, input } = await rotation(key, a, [b])
      expect(await caller(a.userId).rotate(input)).toEqual({ keyId: next.keyId })
      expect(await caller(a.userId).rotate(input)).toEqual({ keyId: next.keyId })
      expect(await groupOf(groupId)).toMatchObject({ currentKeyId: next.keyId, rotationNeededAt: null })
      expect((await wrapsOf(next.keyId)).map((w) => w.userId).sort()).toEqual([a.userId, b.userId].sort())
      expect(await db.select().from(schema.groupQrInvites).where(eq(schema.groupQrInvites.groupId, groupId))).toEqual([])
      // 版を飛ばした鍵は入らない
      const skipped = await rotation({ ...next, version: 2 }, a, [b])
      await expect(caller(a.userId).rotate({ ...skipped.input, version: 4 })).rejects.toMatchObject({
        message: "E2EE_GROUP_KEY_OUTDATED",
      })
    })

    it("証しの合わない人を除いて進められ、除かれた人は鍵待ちになる", async () => {
      const { devices, groupId, key } = await groups.encrypted(3)
      const [a, b, c] = devices
      const { next, input } = await rotation(key, a, [b], [c.userId])
      await caller(a.userId).rotate(input)
      const { members, chain } = await caller(c.userId).getState({ groupId })
      expect(members.find((m) => m.userId === c.userId)).toMatchObject({ hasWrap: false, holdsKey: false })
      expect(chain.map((k) => k.keyId)).toEqual([key.keyId])
      // 鍵待ちの人がいても、次の入れ替えは残りの人だけで進む
      const again = await rotation(next, a, [b])
      await caller(a.userId).rotate(again.input)
      expect((await groupOf(groupId)).currentKeyId).toBe(again.next.keyId)
      // 替わった後に届いた前の入れ替えの送り直しに、もう今の鍵でない ID を成功として返さない
      await expect(caller(a.userId).rotate(input)).rejects.toMatchObject({ message: "E2EE_GROUP_KEY_OUTDATED" })
    })
  })

  describe("saveSelfWrap・rewrapAfterReset", () => {
    it("受け取った今の鍵の self を置くと、鍵を持つ人になる。世代の違うもの・包みのない人は断る", async () => {
      const { devices, groupId, key } = await groups.encrypted(3)
      const [a, b, c] = devices
      const access = await accessOf(key)
      const { selfWrapped } = (await distribution(key, b, [])).self
      await expect(
        caller(b.userId).saveSelfWrap({ ...access, generation: 2, selfWrapped })
      ).rejects.toMatchObject({ message: "E2EE_KEY_OUTDATED" })
      await caller(b.userId).saveSelfWrap({ ...access, generation: 1, selfWrapped })
      const { members, chain } = await caller(b.userId).getState({ groupId })
      expect(members.find((m) => m.userId === b.userId)).toMatchObject({ holdsKey: true })
      expect(chain[0]).toMatchObject({ selfWrapped, sealed: expect.stringMatching(/^g1\./) })

      await db.delete(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.userId, c.userId))
      await expect(
        caller(c.userId).saveSelfWrap({ ...access, generation: 1, selfWrapped })
      ).rejects.toMatchObject({ message: "E2EE_GROUP_KEY_WAITING" })
      expect(a.userId).not.toBe(b.userId)
    })

    it("作り直しの後に、写しの鍵を新しい公開鍵と DK で登録し直すと、渡し直しは要らない", async () => {
      const { devices, groupId, key } = await groups.encrypted(2)
      const [, b] = devices
      await runReset(db, b.userId)
      expect(await identityOf(b.userId)).toBeUndefined()
      expect((await wrapsOf(key.keyId)).map((w) => w.userId)).not.toContain(b.userId)
      // 前に暗号化したグループに入った印は残り、古いアプリは更新に進む
      expect((await keySetOf(b.userId)).groupEncryptedAt).not.toBeNull()
      const renewed = await createDevice(db, b.userId, 2)
      const { publicKey, selfWrapped, memberProof } = (await distribution(key, renewed, [])).self
      const input = { ...(await accessOf(key)), publicKey, selfWrapped, memberProof }
      await expect(caller(b.userId).rewrapAfterReset(input)).rejects.toMatchObject({ message: "E2EE_IDENTITY_MISSING" })
      await caller(b.userId).registerIdentity(await identityInput(renewed))
      await expect(
        caller(b.userId).rewrapAfterReset({ ...input, publicKey: b.identity.publicKey })
      ).rejects.toMatchObject({ message: "E2EE_IDENTITY_CHANGED" })
      await db.insert(schema.groupJoinRequests).values({ groupId, userId: b.userId, kind: "rekey", publicKey })
      await caller(b.userId).rewrapAfterReset(input)
      const { members } = await caller(b.userId).getState({ groupId })
      expect(members.find((m) => m.userId === b.userId)).toMatchObject({ publicKey, memberProof, holdsKey: true })
      expect(await db.select().from(schema.groupJoinRequests).where(eq(schema.groupJoinRequests.groupId, groupId))).toEqual([])
    })
  })

  it("平文のグループでは、鍵の操作は始まっていないと断る", async () => {
    const a = await groups.device()
    const groupId = await fixture.plainGroup(a.userId)
    const { input } = await rotation(generateGroupKey(groupId, 1), a, [])
    await expect(caller(a.userId).rotate(input)).rejects.toMatchObject({ message: "E2EE_GROUP_NOT_STARTED" })
  })

  it("画面の利用者とセッションの利用者が違えば断る", async () => {
    const { devices: [a], groupId, key } = await groups.encrypted(1)
    const changed = { code: "UNAUTHORIZED", message: "SESSION_USER_CHANGED" }
    await expect(caller(a.userId).getState({ groupId, expectedUserId: "someone" })).rejects.toMatchObject(changed)
    const { input } = await rotation(key, a, [])
    await expect(caller(a.userId).rotate({ ...input, expectedUserId: "someone" })).rejects.toMatchObject(changed)
    expect(await keysOf(groupId)).toHaveLength(1)
  })
})
