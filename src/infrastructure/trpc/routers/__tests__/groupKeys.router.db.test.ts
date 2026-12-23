// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { generateGroupKey, openSelfWrap, toBase64Url, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { createE2eeFixture, e1, type KeyState } from "@/test/e2eeDb"
import {
  accessOf,
  createDevice,
  distribution,
  encryptRows,
  groupValue,
  identityInput,
  rotation,
  runReset,
  startInput,
  type TestDevice,
} from "@/test/groupKeyDevice"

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

const PLAIN = "牛乳"
const WRONG = toBase64Url(new Uint8Array(32).fill(9))

describe.skipIf(!TEST_DB_URL)("groupKeys ルーター（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let groupKeysRouter: typeof import("../groupKeys").groupKeysRouter
  let push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService.push
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    groupKeysRouter = (await import("../groupKeys")).groupKeysRouter
    const { syncPushService } = await import("@/modules/sync/application/services/SyncPushService")
    push = syncPushService.push.bind(syncPushService)
    fixture = createE2eeFixture(db)
  })

  beforeEach(() => {
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    resetRateLimiters()
  })
  afterEach(() => vi.unstubAllEnvs())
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

  /** 鍵の組のある利用者と端末。公開鍵も登録する */
  async function device(state: KeyState = "migrated"): Promise<TestDevice> {
    const created = await createDevice(db, await fixture.user(state))
    await caller(created.userId).registerIdentity(await identityInput(created))
    return created
  }

  /** 切り替えを始めたグループ */
  async function startedGroup(count = 2, options: { withRows?: boolean } = {}) {
    const devices = await Promise.all(Array.from({ length: count }, () => device()))
    const groupId = await fixture.group(...devices.map((d) => d.userId))
    const rows = options.withRows ? await fixture.rows(devices[0].userId, groupId, PLAIN) : null
    const key = generateGroupKey(groupId, 1)
    await caller(devices[0].userId).start(await startInput(key, devices[0], devices.slice(1)))
    return { devices, groupId, key, rows }
  }

  /** 平文の行がなくなるまで暗号化し直して、切り替え済みにする */
  async function finish(by: TestDevice, key: GroupKey) {
    const access = await accessOf(key)
    const { rows } = await caller(by.userId).pendingRows(access)
    if (rows.length > 0) await caller(by.userId).reencrypt({ ...access, rows: (await encryptRows(key, rows)) as never })
    return caller(by.userId).complete(access)
  }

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
      const { devices, key, groupId } = await startedGroup(2)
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
      const { groupId, key } = await startedGroup(2)
      const outsider = await device()
      const denied = { code: "FORBIDDEN", message: "E2EE_GROUP_NOT_MEMBER" }
      await expect(caller(outsider.userId).getState({ groupId })).rejects.toMatchObject(denied)
      await expect(caller(outsider.userId).getState({ groupId: crypto.randomUUID() })).rejects.toMatchObject(denied)
      // 正しい通行の値を知っていても、メンバーでなければ断る
      const access = await accessOf(key)
      await expect(caller(outsider.userId).pendingRows(access)).rejects.toMatchObject(denied)
      await expect(caller(outsider.userId).complete(access)).rejects.toMatchObject(denied)
      expect((await caller(outsider.userId).listMyWraps()).groups).toEqual([])
    })

    it("メンバーには、本人の包みと鎖だけと、全員の公開鍵・証し・鍵の持ち方を返す", async () => {
      const { devices, groupId, key } = await startedGroup(2)
      const [a, b] = devices
      const stateOfB = await caller(b.userId).getState({ groupId })
      expect(stateOfB).toMatchObject({
        state: "switching",
        currentKeyId: key.keyId,
        rotationNeeded: false,
        startAllowed: true,
        chain: [{ keyId: key.keyId, version: 1, previousWrapped: null, selfWrapped: null }],
      })
      expect(stateOfB.chain[0].sealed).toMatch(/^g1\./)
      const byUser = new Map(stateOfB.members.map((m) => [m.userId, m]))
      expect(byUser.get(a.userId)).toMatchObject({ publicKey: a.identity.publicKey, ready: true, hasWrap: true, holdsKey: true })
      expect(byUser.get(b.userId)).toMatchObject({ publicKey: b.identity.publicKey, ready: true, hasWrap: true, holdsKey: false })
      // A の包みは B に返さない
      const wrapOfA = (await wrapsOf(key.keyId)).find((w) => w.userId === a.userId)!
      expect(JSON.stringify(stateOfB)).not.toContain(wrapOfA.selfWrapped)
    })

    it("グループを消した後も、本人の包みと鎖を返す", async () => {
      const { devices, groupId, key } = await startedGroup(1)
      const { next, input } = await rotation(key, devices[0], [])
      await caller(devices[0].userId).rotate(input)
      await db.delete(schema.groups).where(eq(schema.groups.id, groupId))
      const { identity, groups } = await caller(devices[0].userId).listMyWraps()
      expect(identity).toEqual({
        generation: 1,
        publicKey: devices[0].identity.publicKey,
        wrappedPrivateKey: devices[0].identity.wrappedPrivateKey,
      })
      expect(groups).toEqual([{ groupId, chain: [expect.objectContaining({ version: 1 }), expect.objectContaining({ version: 2 })] }])
      const newest = groups[0].chain[1]
      const opened = await openSelfWrap(devices[0].dataKey, devices[0].userId, next, newest.selfWrapped!)
      expect(toBase64Url(opened.raw)).toBe(toBase64Url(next.raw))
    })

    it("抜けた後の版の鍵は、包みにも鎖にも入らない", async () => {
      const { devices, groupId, key } = await startedGroup(2)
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

  describe("start", () => {
    it("全員の準備がそろうまで切り替わらない", async () => {
      const [a, b] = [await device(), await device()]
      const notRegistered = await createDevice(db, await fixture.user("migrated"))
      const notMigrated = await device("encrypting")
      for (const third of [notRegistered, notMigrated]) {
        const groupId = await fixture.group(a.userId, b.userId, third.userId)
        const input = await startInput(generateGroupKey(groupId, 1), a, [b, third])
        await expect(caller(a.userId).start(input)).rejects.toMatchObject({ message: "E2EE_GROUP_NOT_READY" })
        expect(await groupOf(groupId)).toMatchObject({ currentKeyId: null, encryptionStartedAt: null })
        expect(await keysOf(groupId)).toEqual([])
        const { members } = await caller(b.userId).getState({ groupId })
        expect(members.filter((m) => !m.ready).map((m) => m.userId)).toEqual([third.userId])
        const create = { opId: crypto.randomUUID(), entity: "item" as const, entityId: crypto.randomUUID(), type: "create" as const }
        const pushed = await push(b.userId, [{ ...create, patch: { name: PLAIN, groupId }, clientTime: new Date().toISOString() }], 3)
        expect(pushed.results[0].status).toBe("applied")
      }
    })

    it("スイッチが on でなければ切り替わらず、切り替わったグループは使える", async () => {
      const started = await startedGroup(1)
      const a = await device()
      const groupId = await fixture.group(a.userId)
      const input = await startInput(generateGroupKey(groupId, 1), a, [])
      for (const value of [undefined, "off", "ON", "true", ""]) {
        vi.stubEnv("E2EE_GROUP_ENCRYPTION", value)
        await expect(caller(a.userId).start(input)).rejects.toMatchObject({ message: "E2EE_GROUP_ENCRYPTION_OFF" })
        expect(await caller(a.userId).getState({ groupId })).toMatchObject({ state: "plain", startAllowed: false })
      }
      expect(await keysOf(groupId)).toEqual([])
      await finish(started.devices[0], started.key)
      const { input: next } = await rotation(started.key, started.devices[0], [])
      expect(await caller(started.devices[0].userId).rotate(next)).toEqual({ keyId: next.newKeyId })
    })

    it("秘密鍵を持つことを示せなければ断る", async () => {
      const a = await device()
      const groupId = await fixture.group(a.userId)
      const input = await startInput(generateGroupKey(groupId, 1), a, [])
      await expect(caller(a.userId).start({ ...input, identityProof: WRONG })).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "E2EE_IDENTITY_PROOF_INVALID",
      })
      expect(await keysOf(groupId)).toEqual([])
    })

    it("包みの相手か公開鍵が、今のメンバーと違えば断る", async () => {
      const [a, b, outsider] = [await device(), await device(), await device()]
      const groupId = await fixture.group(a.userId, b.userId)
      const key = generateGroupKey(groupId, 1)
      const swapped = { userId: b.userId, identity: outsider.identity }
      for (const others of [[], [b, outsider], [outsider], [b, b], [swapped]]) {
        await expect(caller(a.userId).start(await startInput(key, a, others))).rejects.toMatchObject({
          code: "CONFLICT",
          message: "E2EE_GROUP_MEMBERS_CHANGED",
        })
      }
      expect(await keysOf(groupId)).toEqual([])
    })

    it("始めると、メンバーの全員に印が付く。同じ要求の送り直しは成功し、別の鍵では始められない", async () => {
      const [a, b] = [await device(), await device()]
      const groupId = await fixture.group(a.userId, b.userId)
      const key = generateGroupKey(groupId, 1)
      const input = await startInput(key, a, [b])
      expect(await caller(a.userId).start(input)).toEqual({ keyId: key.keyId })
      expect(await caller(a.userId).start(input)).toEqual({ keyId: key.keyId })
      expect((await keySetOf(a.userId)).groupEncryptedAt).toBeInstanceOf(Date)
      expect((await keySetOf(b.userId)).groupEncryptedAt).toBeInstanceOf(Date)
      const late = await startInput(generateGroupKey(groupId, 1), b, [a])
      await expect(caller(b.userId).start(late)).rejects.toMatchObject({ message: "E2EE_GROUP_ALREADY_STARTED" })
      expect(await keysOf(groupId)).toHaveLength(1)
    })
  })

  describe("pendingRows・reencrypt・complete", () => {
    it("行とグループの名前（論理削除・ほかの人の行も含む）を受け取り、別のメンバーの端末からも切り替えを終えられる", async () => {
      const { devices, groupId, key, rows } = await startedGroup(2, { withRows: true })
      const [a, b] = devices
      const former = await fixture.user()
      const formerRows = await fixture.rows(former, groupId, "抜けた人の卵")
      const personal = await fixture.rows(a.userId, null, e1())
      await db.update(schema.items).set({ deletedAt: new Date() }).where(eq(schema.items.id, rows!.item))
      const access = await accessOf(key)

      const pending = (await caller(b.userId).pendingRows(access)).rows
      const ids = [groupId, ...Object.values(rows!), ...Object.values(formerRows)]
      expect(pending.map((r) => r.id).sort()).toEqual(ids.sort())
      expect(pending.find((r) => r.table === "groups")).toMatchObject({ values: { name: "家族" } })
      expect((await caller(a.userId).pendingRows({ ...access, limit: 3 })).rows).toHaveLength(3)

      await expect(caller(b.userId).complete(access)).rejects.toMatchObject({ message: "E2EE_MIGRATION_INCOMPLETE" })
      const before = (await db.select().from(schema.items).where(eq(schema.items.id, rows!.item)))[0]
      const encrypted = (await encryptRows(key, pending)) as never[]
      expect(await caller(b.userId).reencrypt({ ...access, rows: encrypted })).toEqual({ updated: 9, skipped: 0 })
      // 同じものをもう一度送っても、書き換わらない
      expect(await caller(a.userId).reencrypt({ ...access, rows: encrypted })).toEqual({ updated: 0, skipped: 9 })
      const after = (await db.select().from(schema.items).where(eq(schema.items.id, rows!.item)))[0]
      expect(after.fieldModifiedAt).toEqual(before.fieldModifiedAt)
      expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime())

      const { migratedAt } = await caller(b.userId).complete(access)
      expect(await caller(a.userId).complete(access)).toEqual({ migratedAt })
      expect((await groupOf(groupId)).name).toMatch(new RegExp(`^e1\\.g${key.keyId}\\.`))
      expect((await caller(a.userId).getState({ groupId })).state).toBe("encrypted")
      expect((await db.select().from(schema.items).where(eq(schema.items.id, personal.item)))[0].name).toBe(e1())
    })

    it("切り替え済みにすると、グループの行の操作の記録だけが、だれのものでも消える", async () => {
      const { devices, groupId, key, rows } = await startedGroup(1, { withRows: true })
      const [a] = devices
      const former = await fixture.user()
      const personal = await fixture.rows(a.userId, null, e1())
      const record = (userId: string, entity: string, entityId: string) => ({
        id: crypto.randomUUID(), userId, entity, entityId, operation: "update", payload: JSON.stringify({ patch: { name: PLAIN } }),
      })
      const kept = record(a.userId, "item", personal.item)
      await db.insert(schema.syncOperations).values([
        record(a.userId, "item", rows!.item),
        record(former, "tag", rows!.tag),
        record(former, "list", rows!.list),
        record(a.userId, "listItem", rows!.listItem),
        kept,
      ])
      await finish(a, key)
      const left = [
        ...(await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, a.userId))),
        ...(await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, former))),
      ]
      expect(left.map((r) => r.id)).toEqual([kept.id])
      expect((await groupOf(groupId)).migratedAt).toBeInstanceOf(Date)
    })

    it("今の鍵でない値・大きすぎる値・ほかのグループの行・読んだ後に変わった行は書かない", async () => {
      const { devices, groupId, key, rows } = await startedGroup(1, { withRows: true })
      const other = await startedGroup(1, { withRows: true })
      const [a] = devices
      const access = await accessOf(key)
      const pending = (await caller(a.userId).pendingRows(access)).rows
      const item = pending.find((r) => r.id === rows!.item)!
      const cell = { table: "items", column: "name", rowId: item.id } as const
      const row = (values: Record<string, string>, over: object = {}) =>
        ({ table: "items", id: item.id, baseUpdatedAt: item.updatedAt, values, ...over }) as never
      const good = await groupValue(key, cell, PLAIN)
      const foreign = (await caller(other.devices[0].userId).pendingRows(await accessOf(other.key))).rows.find((r) => r.table === "items")!
      const bad = [
        row({ name: "平文" }),
        row({ name: e1() }),
        row({ name: await groupValue(other.key, cell, PLAIN) }),
        row({ name: await groupValue(key, cell, "あ".repeat(400)) }),
        row({ name: good, memo: "平文" }),
        row({ name: good }, { baseUpdatedAt: "2020-01-01 00:00:00.000000" }),
        row({ name: good }, { id: foreign.id, baseUpdatedAt: foreign.updatedAt }),
        { table: "groups", id: other.groupId, baseUpdatedAt: item.updatedAt, values: { name: good } } as never,
      ]
      expect(await caller(a.userId).reencrypt({ ...access, rows: bad })).toEqual({ updated: 0, skipped: bad.length })
      expect((await groupOf(groupId)).name).toBe("家族")
      expect((await db.select().from(schema.items).where(eq(schema.items.id, item.id)))[0].name).toBe(PLAIN)
    })

    it("切り替え中に鍵が替わったら、前の鍵の値はそのまま残し、続きは新しい鍵で行う", async () => {
      const { devices, key, rows } = await startedGroup(1, { withRows: true })
      const [a] = devices
      const access = await accessOf(key)
      const [first, ...rest] = (await caller(a.userId).pendingRows(access)).rows
      await caller(a.userId).reencrypt({ ...access, rows: (await encryptRows(key, [first])) as never })
      const { next, input } = await rotation(key, a, [])
      await caller(a.userId).rotate(input)

      const outdated = { code: "CONFLICT", message: "E2EE_GROUP_KEY_OUTDATED" }
      await expect(caller(a.userId).pendingRows(access)).rejects.toMatchObject(outdated)
      await expect(caller(a.userId).complete(access)).rejects.toMatchObject(outdated)
      const pending = (await caller(a.userId).pendingRows(await accessOf(next))).rows
      expect(pending.map((r) => r.id).sort()).toEqual(rest.map((r) => r.id).sort())
      await finish(a, next)
      expect((await db.select().from(schema.items).where(eq(schema.items.id, rows!.item)))[0].name).toContain(next.keyId)
    })

    it("鍵の入れ替えを待っている間は、暗号化し直しも完了もできない（読むことはできる）", async () => {
      const { devices, groupId, key } = await startedGroup(1, { withRows: true })
      const [a] = devices
      const access = await accessOf(key)
      const { rows } = await caller(a.userId).pendingRows(access)
      await db.update(schema.groups).set({ rotationNeededAt: new Date() }).where(eq(schema.groups.id, groupId))
      const outdated = { message: "E2EE_GROUP_KEY_OUTDATED" }
      const encrypted = (await encryptRows(key, rows)) as never
      await expect(caller(a.userId).reencrypt({ ...access, rows: encrypted })).rejects.toMatchObject(outdated)
      await expect(caller(a.userId).complete(access)).rejects.toMatchObject(outdated)
      expect((await caller(a.userId).pendingRows(access)).rows).toHaveLength(rows.length)
    })
  })

  describe("rotate", () => {
    it("鍵を持つことを示せない要求は断られ、鍵は変わらない", async () => {
      const { devices, groupId, key } = await startedGroup(2)
      const [a, b] = devices
      const { input } = await rotation(key, a, [b])
      const denied = { code: "FORBIDDEN", message: "E2EE_GROUP_ACCESS_INVALID" }
      const access = { ...(await accessOf(key)), accessValue: WRONG }
      await expect(caller(a.userId).rotate({ ...input, accessValue: WRONG })).rejects.toMatchObject(denied)
      await expect(caller(a.userId).pendingRows(access)).rejects.toMatchObject(denied)
      await expect(caller(a.userId).complete(access)).rejects.toMatchObject(denied)
      const { selfWrapped, publicKey, memberProof } = input.self
      await expect(caller(b.userId).saveSelfWrap({ ...access, generation: 1, selfWrapped })).rejects.toMatchObject(denied)
      await expect(
        caller(b.userId).rewrapAfterReset({ ...access, publicKey, selfWrapped, memberProof })
      ).rejects.toMatchObject(denied)
      expect((await groupOf(groupId)).currentKeyId).toBe(key.keyId)
      expect(await keysOf(groupId)).toHaveLength(1)
    })

    it("残ったメンバーとちょうど同じ相手に渡したときだけ替わり、入れ替えの印と QR の招待が消える", async () => {
      const { devices, groupId, key } = await startedGroup(3)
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
      const { devices, groupId, key } = await startedGroup(3)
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
      const { devices, groupId, key } = await startedGroup(3)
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
      const { devices, groupId, key } = await startedGroup(2)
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
    const a = await device()
    const groupId = await fixture.group(a.userId)
    const { input } = await rotation(generateGroupKey(groupId, 1), a, [])
    await expect(caller(a.userId).rotate(input)).rejects.toMatchObject({ message: "E2EE_GROUP_NOT_STARTED" })
  })

  it("画面の利用者とセッションの利用者が違えば断る", async () => {
    const a = await device()
    const groupId = await fixture.group(a.userId)
    const changed = { code: "UNAUTHORIZED", message: "SESSION_USER_CHANGED" }
    await expect(caller(a.userId).getState({ groupId, expectedUserId: "someone" })).rejects.toMatchObject(changed)
    const input = { ...(await startInput(generateGroupKey(groupId, 1), a, [])), expectedUserId: "someone" }
    await expect(caller(a.userId).start(input)).rejects.toMatchObject(changed)
  })
})
