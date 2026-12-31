// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { toBase64Url, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { accessOf, createDevice, distribution, identityInput, rotation, type TestDevice } from "@/test/groupKeyDevice"

/**
 * グループの鍵の API（#300 の 1.4）を壊しにいく: 抜けた人・鍵待ちの人・別のグループの鍵、入力の上限、秘密の値の漏れ
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

const NOT_MEMBER = { code: "FORBIDDEN", message: "E2EE_GROUP_NOT_MEMBER" }

/** 指定したバイト数の base64url（詰め物なし） */
const bytes = (length: number, fill = 9) => toBase64Url(new Uint8Array(length).fill(fill))

describe.skipIf(!TEST_DB_URL)("groupKeys ルーターの攻撃（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let and: typeof import("drizzle-orm").and
  let groupKeysRouter: typeof import("../groupKeys").groupKeysRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let groups: ReturnType<typeof createEncryptedGroups>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    ;({ eq, and } = await import("drizzle-orm"))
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
  const leave = (groupId: string, userId: string) =>
    db
      .delete(schema.groupMembers)
      .where(and(eq(schema.groupMembers.groupId, groupId), eq(schema.groupMembers.userId, userId)))

  /** 通行の値を持つ端末が送れる操作の全部 */
  async function everyWrite(by: TestDevice, key: GroupKey) {
    const access = await accessOf(key)
    const { self } = await distribution(key, by, [])
    const { input } = await rotation(key, by, [])
    const api = caller(by.userId)
    return [
      () => api.getState({ groupId: key.groupId }),
      () => api.rotate(input),
      () => api.saveSelfWrap({ ...access, generation: 1, selfWrapped: self.selfWrapped }),
      () => api.rewrapAfterReset({ ...access, ...self }),
    ]
  }

  it("抜けた人は、正しい通行の値を持っていても、何も読めず書けない", async () => {
    const [a, b] = [await groups.device(), await groups.device()]
    const { groupId, key } = await groups.encrypted([a, b])
    await leave(groupId, b.userId)
    const before = { wraps: await wrapsOf(key.keyId), group: await groupOf(groupId) }
    for (const request of await everyWrite(b, key)) await expect(request()).rejects.toMatchObject(NOT_MEMBER)
    expect(await wrapsOf(key.keyId)).toEqual(before.wraps)
    expect(await groupOf(groupId)).toEqual(before.group)
    expect(await keysOf(groupId)).toHaveLength(1)
  })

  it("除かれて鍵待ちの人は、前の鍵の通行の値でも、今の鍵の ID と前の値の組でも書けず、新しい鍵の行を受け取らない", async () => {
    const [a, b] = [await groups.device(), await groups.device()]
    const { groupId, key } = await groups.encrypted([a, b])
    const { next, input } = await rotation(key, a, [], [b.userId])
    await caller(a.userId).rotate(input)

    const old = await accessOf(key)
    const api = caller(b.userId)
    const { selfWrapped } = (await distribution(key, b, [])).self
    const save = { ...old, generation: 1, selfWrapped }
    await expect(api.saveSelfWrap(save)).rejects.toMatchObject({ message: "E2EE_GROUP_KEY_OUTDATED" })
    await expect(api.saveSelfWrap({ ...save, keyId: next.keyId })).rejects.toMatchObject({
      message: "E2EE_GROUP_ACCESS_INVALID",
    })
    const forged = await rotation(next, b, [a])
    await expect(api.rotate({ ...forged.input, accessValue: old.accessValue })).rejects.toMatchObject({
      message: "E2EE_GROUP_ACCESS_INVALID",
    })
    const state = await api.getState({ groupId })
    expect(state.chain.map((k) => k.keyId)).toEqual([key.keyId])
    const wraps = await api.listMyWraps()
    expect(JSON.stringify([state, wraps])).not.toContain(next.keyId === state.currentKeyId ? input.previousWrapped : "-")
    expect((await groupOf(groupId)).currentKeyId).toBe(next.keyId)
  })

  it("両方のグループのメンバーでも、別のグループの鍵と通行の値では、読めず書けない", async () => {
    const a = await groups.device()
    const mine = await groups.encrypted([a])
    const other = await groups.encrypted([a])
    const foreign = await accessOf(other.key)
    const api = caller(a.userId)
    const access = { ...foreign, groupId: mine.groupId }
    const outdated = { message: "E2EE_GROUP_KEY_OUTDATED" }
    const { input } = await rotation(mine.key, a, [])
    const save = { ...access, generation: 1, selfWrapped: input.self.selfWrapped }
    await expect(api.saveSelfWrap(save)).rejects.toMatchObject(outdated)
    await expect(api.rotate({ ...input, ...access })).rejects.toMatchObject(outdated)
    // 今の鍵の ID に、別のグループの通行の値
    const invalid = { message: "E2EE_GROUP_ACCESS_INVALID" }
    await expect(api.saveSelfWrap({ ...save, keyId: mine.key.keyId })).rejects.toMatchObject(invalid)
    await expect(api.rotate({ ...input, accessValue: foreign.accessValue })).rejects.toMatchObject(invalid)
    expect((await groupOf(mine.groupId)).currentKeyId).toBe(mine.key.keyId)
  })

  it("別のグループで使った鍵の ID は、入れ替えに使えず、何も変わらない", async () => {
    const [a, victim] = [await groups.device(), await groups.device()]
    const theirs = await groups.encrypted([victim])
    const exists = { code: "CONFLICT", message: "E2EE_GROUP_KEY_EXISTS" }
    const mine = await groups.encrypted([a])
    const { input } = await rotation(mine.key, a, [])
    await expect(caller(a.userId).rotate({ ...input, newKeyId: theirs.key.keyId })).rejects.toMatchObject(exists)
    expect((await groupOf(mine.groupId)).currentKeyId).toBe(mine.key.keyId)
    expect((await wrapsOf(theirs.key.keyId)).map((w) => w.userId)).toEqual([victim.userId])
  })

  it("件数・形・余分な項目の上限を超える入力は BAD_REQUEST で断る", async () => {
    const a = await groups.device()
    const { groupId, key } = await groups.encrypted([a])
    const api = caller(a.userId)
    const { input } = await rotation(key, a, [])
    const sealed = { userId: "u", publicKey: a.identity.publicKey, sealed: `g1.${bytes(125)}`, memberProof: bytes(32) }
    const identity = await identityInput(a)
    const bad: Record<string, () => Promise<unknown>> = {
      "rotate others 201": () => api.rotate({ ...input, others: Array(201).fill(sealed) }),
      "rotate の生の鍵": () => api.rotate({ ...input, groupKey: bytes(32) } as never),
      "rotate の短い sealed": () => api.rotate({ ...input, others: [{ ...sealed, sealed: `g1.${bytes(124)}` }] }),
      "rotate の長い sealed": () => api.rotate({ ...input, others: [{ ...sealed, sealed: `g1.${bytes(126)}` }] }),
      "rotate の 64 バイトの公開鍵": () => api.rotate({ ...input, self: { ...input.self, publicKey: bytes(64, 4) } }),
      "rotate の 66 バイトの公開鍵": () => api.rotate({ ...input, self: { ...input.self, publicKey: bytes(66, 4) } }),
      "rotate の 59 バイトの self": () => api.rotate({ ...input, self: { ...input.self, selfWrapped: `w1.${bytes(59)}` } }),
      "rotate の 61 バイトの self": () => api.rotate({ ...input, self: { ...input.self, selfWrapped: `w1.${bytes(61)}` } }),
      "rotate の 15 文字の鍵 ID": () => api.rotate({ ...input, newKeyId: "A".repeat(15) }),
      "rotate の 17 文字の鍵 ID": () => api.rotate({ ...input, newKeyId: "A".repeat(17) }),
      "rotate 版 1": () => api.rotate({ ...input, version: 1 }),
      "rotate 版が大きすぎる": () => api.rotate({ ...input, version: 2 ** 31 }),
      "rotate excluded 201": () => api.rotate({ ...input, excluded: Array(201).fill("u") }),
      "memberProofs 201": () =>
        api.registerIdentity({ ...identity, memberProofs: Array(201).fill({ keyId: key.keyId, memberProof: bytes(32) }) }),
      "registerIdentity の生の秘密鍵": () => api.registerIdentity({ ...identity, privateKey: bytes(32) } as never),
    }
    for (const [name, request] of Object.entries(bad)) {
      const code = await request().then(
        () => "成功した",
        (error: { code?: string }) => error.code
      )
      expect([name, code]).toEqual([name, "BAD_REQUEST"])
    }
    expect(await keysOf(groupId)).toHaveLength(1)
    // 上限ちょうどは、入力の確かめを通る
    await expect(api.rotate({ ...input, others: Array(200).fill(sealed) })).rejects.toMatchObject({
      message: "E2EE_GROUP_MEMBERS_CHANGED",
    })
  })

  it("断るときのエラーに、authKey・本人の値・通行の値を入れない", async () => {
    const a = await groups.device()
    const { key } = await groups.encrypted([a])
    const access = await accessOf(key)
    const identity = await identityInput(a)
    const api = caller(a.userId)
    const { input } = await rotation(key, a, [])
    const { selfWrapped } = input.self
    const secrets = [a.authKey, a.identity.proof, access.accessValue]
    const requests = [
      () => api.registerIdentity({ ...identity, generation: 2 }),
      () => api.registerIdentity({ ...identity, publicKey: "x" }),
      () => api.registerIdentity({ ...identity, extra: 1 } as never),
      () => api.rotate({ ...input, newKeyId: "x" }),
      () => api.rotate({ ...input, others: [{ userId: "u" }] as never }),
      () => api.rotate({ ...input, version: 3 }),
      () => api.saveSelfWrap({ ...access, generation: 2, selfWrapped }),
      () => api.saveSelfWrap({ ...access, generation: 1, selfWrapped, extra: 1 } as never),
      () => caller(crypto.randomUUID()).saveSelfWrap({ ...access, generation: 1, selfWrapped }),
    ]
    for (const request of requests) {
      const error = (await request().then(
        () => null,
        (e: unknown) => e
      )) as Error
      expect(error).not.toBeNull()
      const text = `${error.message} ${JSON.stringify(error.cause ?? null)}`
      for (const secret of secrets) expect(text).not.toContain(secret)
    }
  })

  it("公開鍵の登録の memberProofs に、ほかの人の包みの鍵を入れても、自分の包みしか変わらない", async () => {
    const [victim, attacker] = [await groups.device(), await groups.device()]
    const { key } = await groups.encrypted([victim])
    const before = await wrapsOf(key.keyId)
    const again = await createDevice(db, attacker.userId)
    await caller(attacker.userId).registerIdentity(
      await identityInput(again, {
        previousPublicKey: attacker.identity.publicKey,
        memberProofs: [{ keyId: key.keyId, memberProof: bytes(32) }],
      })
    )
    expect(await wrapsOf(key.keyId)).toEqual(before)
  })

  it("2 台が同時に公開鍵を登録しても、残るのは 1 つで、もう 1 台は断られる", async () => {
    for (let i = 0; i < 10; i++) {
      const userId = await fixture.user("ready")
      const first = await createDevice(db, userId)
      const second = { ...(await createDevice(db, userId)) }
      // 後から置いた authKey が有効になる
      const devices = [{ ...first, authKey: second.authKey }, second]
      const results = await Promise.allSettled(
        devices.map(async (d) => caller(userId).registerIdentity(await identityInput(d)))
      )
      const won = results.findIndex((r) => r.status === "fulfilled")
      expect(results[1 - won]).toMatchObject({ status: "rejected", reason: { message: "E2EE_IDENTITY_CHANGED" } })
      const [stored] = await db.select().from(schema.e2eeIdentityKeys).where(eq(schema.e2eeIdentityKeys.userId, userId))
      expect(stored.publicKey).toBe(devices[won].identity.publicKey)
    }
  })

  it("ログインしていなければ、どの手続きも断る", async () => {
    const anonymous = groupKeysRouter.createCaller({})
    const procedures = Object.keys(groupKeysRouter._def.procedures)
    expect(procedures).toHaveLength(6)
    for (const name of procedures) {
      await expect((anonymous as never as Record<string, (input?: unknown) => Promise<unknown>>)[name]({})).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      })
    }
  })

  it("鍵の操作は 1 分 60 回まで", async () => {
    const a = await groups.device()
    const input = await identityInput(a)
    resetRateLimiters()
    for (let i = 0; i < 60; i++) await caller(a.userId).registerIdentity(input)
    await expect(caller(a.userId).registerIdentity(input)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
  })
})
