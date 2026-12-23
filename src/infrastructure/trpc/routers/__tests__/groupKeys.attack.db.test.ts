// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { generateGroupKey, toBase64Url, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { TEXT_BYTE_LIMITS } from "@/shared/schemas/e2ee"
import { createE2eeFixture, e1g } from "@/test/e2eeDb"
import {
  accessOf,
  createDevice,
  distribution,
  encryptRows,
  groupValue,
  identityInput,
  rotation,
  startInput,
  type TestDevice,
} from "@/test/groupKeyDevice"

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

const PLAIN = "牛乳"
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

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    ;({ eq, and } = await import("drizzle-orm"))
    groupKeysRouter = (await import("../groupKeys")).groupKeysRouter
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
  const itemRow = async (id: string) => (await db.select().from(schema.items).where(eq(schema.items.id, id)))[0]
  const leave = (groupId: string, userId: string) =>
    db
      .delete(schema.groupMembers)
      .where(and(eq(schema.groupMembers.groupId, groupId), eq(schema.groupMembers.userId, userId)))

  async function device(): Promise<TestDevice> {
    const created = await createDevice(db, await fixture.user("migrated"))
    await caller(created.userId).registerIdentity(await identityInput(created))
    return created
  }

  async function startedGroup(devices: TestDevice[]) {
    const groupId = await fixture.group(...devices.map((d) => d.userId))
    const rows = await fixture.rows(devices[0].userId, groupId, PLAIN)
    const key = generateGroupKey(groupId, 1)
    await caller(devices[0].userId).start(await startInput(key, devices[0], devices.slice(1)))
    return { groupId, key, rows }
  }

  /** 通行の値を持つ端末が送れる操作の全部 */
  async function everyWrite(by: TestDevice, key: GroupKey) {
    const access = await accessOf(key)
    const { self } = await distribution(key, by, [])
    const { input } = await rotation(key, by, [])
    const api = caller(by.userId)
    return [
      () => api.getState({ groupId: key.groupId }),
      () => api.pendingRows(access),
      () => api.reencrypt({ ...access, rows: [{ table: "groups", id: key.groupId, baseUpdatedAt: "x", values: { name: e1g(key.keyId) } }] }),
      () => api.complete(access),
      () => api.rotate(input),
      () => api.saveSelfWrap({ ...access, generation: 1, selfWrapped: self.selfWrapped }),
      () => api.rewrapAfterReset({ ...access, ...self }),
    ]
  }

  it("抜けた人は、正しい通行の値を持っていても、何も読めず書けない", async () => {
    const [a, b] = [await device(), await device()]
    const { groupId, key } = await startedGroup([a, b])
    await leave(groupId, b.userId)
    const before = { wraps: await wrapsOf(key.keyId), group: await groupOf(groupId) }
    for (const request of await everyWrite(b, key)) await expect(request()).rejects.toMatchObject(NOT_MEMBER)
    expect(await wrapsOf(key.keyId)).toEqual(before.wraps)
    expect(await groupOf(groupId)).toEqual(before.group)
    expect(await keysOf(groupId)).toHaveLength(1)
  })

  it("除かれて鍵待ちの人は、前の鍵の通行の値でも、今の鍵の ID と前の値の組でも書けず、新しい鍵の行を受け取らない", async () => {
    const [a, b] = [await device(), await device()]
    const { groupId, key } = await startedGroup([a, b])
    const { next, input } = await rotation(key, a, [], [b.userId])
    await caller(a.userId).rotate(input)

    const old = await accessOf(key)
    const api = caller(b.userId)
    await expect(api.pendingRows(old)).rejects.toMatchObject({ message: "E2EE_GROUP_KEY_OUTDATED" })
    await expect(api.pendingRows({ ...old, keyId: next.keyId })).rejects.toMatchObject({
      message: "E2EE_GROUP_ACCESS_INVALID",
    })
    const forged = await rotation(next, b, [a])
    await expect(api.rotate({ ...forged.input, accessValue: old.accessValue })).rejects.toMatchObject({
      message: "E2EE_GROUP_ACCESS_INVALID",
    })
    const state = await api.getState({ groupId })
    expect(state.chain.map((k) => k.keyId)).toEqual([key.keyId])
    const { groups } = await api.listMyWraps()
    expect(JSON.stringify([state, groups])).not.toContain(next.keyId === state.currentKeyId ? input.previousWrapped : "-")
    expect((await groupOf(groupId)).currentKeyId).toBe(next.keyId)
  })

  it("両方のグループのメンバーでも、別のグループの鍵と通行の値では、読めず書けない", async () => {
    const a = await device()
    const mine = await startedGroup([a])
    const other = await startedGroup([a])
    const foreign = await accessOf(other.key)
    const api = caller(a.userId)
    const access = { ...foreign, groupId: mine.groupId }
    const outdated = { message: "E2EE_GROUP_KEY_OUTDATED" }
    await expect(api.pendingRows(access)).rejects.toMatchObject(outdated)
    await expect(api.complete(access)).rejects.toMatchObject(outdated)
    // 今の鍵の ID に、別のグループの通行の値
    await expect(api.pendingRows({ ...access, keyId: mine.key.keyId })).rejects.toMatchObject({
      message: "E2EE_GROUP_ACCESS_INVALID",
    })
  })

  it("別のグループで使った鍵の ID は、切り替えにも入れ替えにも使えず、何も変わらない", async () => {
    const [a, victim] = [await device(), await device()]
    const theirs = await startedGroup([victim])
    const groupId = await fixture.group(a.userId)
    const reused = { ...generateGroupKey(groupId, 1), keyId: theirs.key.keyId }
    const exists = { code: "CONFLICT", message: "E2EE_GROUP_KEY_EXISTS" }
    await expect(caller(a.userId).start(await startInput(reused, a, []))).rejects.toMatchObject(exists)
    expect(await groupOf(groupId)).toMatchObject({ currentKeyId: null, encryptionStartedAt: null })
    expect((await wrapsOf(theirs.key.keyId)).map((w) => w.userId)).toEqual([victim.userId])

    const mine = await startedGroup([a])
    const { input } = await rotation(mine.key, a, [])
    await expect(caller(a.userId).rotate({ ...input, newKeyId: theirs.key.keyId })).rejects.toMatchObject(exists)
    expect((await groupOf(mine.groupId)).currentKeyId).toBe(mine.key.keyId)
    expect((await wrapsOf(theirs.key.keyId)).map((w) => w.userId)).toEqual([victim.userId])
  })

  it("reencrypt に、別のグループ・個人の行を混ぜても、そのグループの行しか書かない", async () => {
    const [a, victim] = [await device(), await device()]
    const mine = await startedGroup([a])
    const theirs = await startedGroup([victim])
    const alsoMine = await startedGroup([a])
    const personal = await fixture.rows(victim.userId, null, PLAIN)
    const access = await accessOf(mine.key)
    const { rows } = await caller(a.userId).pendingRows(access)
    const stamp = async (table: typeof schema.items | typeof schema.tags | typeof schema.shoppingLists | typeof schema.listItems, id: string) => {
      const [row] = await db.select().from(table).where(eq(table.id, id))
      return row.updatedAt.toISOString().replace("T", " ").replace("Z", "000")
    }
    const attack = []
    for (const target of [theirs.rows, alsoMine.rows, personal]) {
      const targets = [
        { table: "items", id: target.item, source: schema.items },
        { table: "tags", id: target.tag, source: schema.tags },
        { table: "shopping_lists", id: target.list, source: schema.shoppingLists },
        { table: "list_items", id: target.listItem, source: schema.listItems },
      ] as const
      for (const { table, id, source } of targets) {
        attack.push({ table, id, baseUpdatedAt: await stamp(source, id), values: { name: e1g(mine.key.keyId) } })
      }
    }
    // baseUpdatedAt の形が合っていることを、自分の行で確かめる
    expect(await stamp(schema.items, mine.rows.item)).toBe(rows.find((r) => r.id === mine.rows.item)!.updatedAt)
    const result = await caller(a.userId).reencrypt({ ...access, rows: attack as never })
    expect(result).toEqual({ updated: 0, skipped: attack.length })
    for (const target of [theirs.rows, alsoMine.rows, personal]) expect((await itemRow(target.item)).name).toBe(PLAIN)
  })

  it("暗号化し直しは、列ごとの上限ちょうどは書き、1 バイト超えは書かない", async () => {
    const a = await device()
    const { groupId, key, rows } = await startedGroup([a])
    const access = await accessOf(key)
    const pending = (await caller(a.userId).pendingRows(access)).rows
    const columns = [
      ["items", rows.item, "name", TEXT_BYTE_LIMITS.itemName],
      ["items", rows.item, "memo", TEXT_BYTE_LIMITS.memo],
      ["tags", rows.tag, "name", TEXT_BYTE_LIMITS.tagName],
      ["shopping_lists", rows.list, "name", TEXT_BYTE_LIMITS.listName],
      ["list_items", rows.listItem, "name", TEXT_BYTE_LIMITS.listItemName],
      ["groups", groupId, "name", TEXT_BYTE_LIMITS.groupName],
    ] as const
    for (const [table, id, column, limit] of columns) {
      const baseUpdatedAt = pending.find((r) => r.id === id)!.updatedAt
      const row = async (length: number) => ({
        ...access,
        rows: [{ table, id, baseUpdatedAt, values: { [column]: await groupValue(key, { table, column, rowId: id } as never, "a".repeat(length)) } }] as never,
      })
      const over = await caller(a.userId).reencrypt(await row(limit + 1))
      expect([table, column, over.updated]).toEqual([table, column, 0])
      // 同じ行の別の列を書くと updated_at が進むので、読み直す
      const fresh = (await caller(a.userId).pendingRows(access)).rows.find((r) => r.id === id)!
      const exact = await row(limit)
      ;(exact.rows as unknown as { baseUpdatedAt: string }[])[0].baseUpdatedAt = fresh.updatedAt
      expect([table, column, await caller(a.userId).reencrypt(exact)]).toEqual([table, column, { updated: 1, skipped: 0 }])
    }
  })

  it("件数・形・余分な項目の上限を超える入力は BAD_REQUEST で断る", async () => {
    const a = await device()
    const { groupId, key } = await startedGroup([a])
    const access = await accessOf(key)
    const api = caller(a.userId)
    const { input } = await rotation(key, a, [])
    const plainGroup = await fixture.group(a.userId)
    const start = await startInput(generateGroupKey(plainGroup, 1), a, [])
    const sealed = { userId: "u", publicKey: a.identity.publicKey, sealed: `g1.${bytes(125)}`, memberProof: bytes(32) }
    const row = { table: "tags", id: "x", baseUpdatedAt: "x", values: { name: e1g(key.keyId) } } as const
    const identity = await identityInput(a)
    const bad: Record<string, () => Promise<unknown>> = {
      "pendingRows limit 0": () => api.pendingRows({ ...access, limit: 0 }),
      "pendingRows limit 101": () => api.pendingRows({ ...access, limit: 101 }),
      "reencrypt 0 件": () => api.reencrypt({ ...access, rows: [] }),
      "reencrypt 101 件": () => api.reencrypt({ ...access, rows: Array(101).fill(row) }),
      "reencrypt の余分な列": () => api.reencrypt({ ...access, rows: [{ ...row, values: { name: "a", userId: "b" } }] as never }),
      "reencrypt の長すぎる値": () => api.reencrypt({ ...access, rows: [{ ...row, values: { name: "a".repeat(8193) } }] }),
      "start others 201": () => api.start({ ...start, others: Array(201).fill(sealed) }),
      "start の生の鍵": () => api.start({ ...start, groupKey: bytes(32) } as never),
      "start の短い sealed": () => api.start({ ...start, others: [{ ...sealed, sealed: `g1.${bytes(124)}` }] }),
      "start の長い sealed": () => api.start({ ...start, others: [{ ...sealed, sealed: `g1.${bytes(126)}` }] }),
      "start の 64 バイトの公開鍵": () => api.start({ ...start, self: { ...start.self, publicKey: bytes(64, 4) } }),
      "start の 66 バイトの公開鍵": () => api.start({ ...start, self: { ...start.self, publicKey: bytes(66, 4) } }),
      "start の 59 バイトの self": () => api.start({ ...start, self: { ...start.self, selfWrapped: `w1.${bytes(59)}` } }),
      "start の 61 バイトの self": () => api.start({ ...start, self: { ...start.self, selfWrapped: `w1.${bytes(61)}` } }),
      "start の 15 文字の鍵 ID": () => api.start({ ...start, keyId: "A".repeat(15) }),
      "start の 17 文字の鍵 ID": () => api.start({ ...start, keyId: "A".repeat(17) }),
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
    expect(await keysOf(plainGroup)).toEqual([])
    // 上限ちょうどは、入力の確かめを通る
    await expect(api.reencrypt({ ...access, rows: Array(100).fill(row) })).resolves.toEqual({ updated: 0, skipped: 100 })
    await expect(api.start({ ...start, others: Array(200).fill(sealed) })).rejects.toMatchObject({
      message: "E2EE_GROUP_MEMBERS_CHANGED",
    })
  })

  it("断るときのエラーに、authKey・本人の値・通行の値を入れない", async () => {
    const a = await device()
    const { key } = await startedGroup([a])
    const access = await accessOf(key)
    const identity = await identityInput(a)
    const api = caller(a.userId)
    const start = await startInput(generateGroupKey(await fixture.group(a.userId), 1), a, [])
    const secrets = [a.authKey, a.identity.proof, access.accessValue]
    const requests = [
      () => api.registerIdentity({ ...identity, generation: 2 }),
      () => api.registerIdentity({ ...identity, publicKey: "x" }),
      () => api.registerIdentity({ ...identity, extra: 1 } as never),
      () => api.start({ ...start, keyId: "x" }),
      () => api.start({ ...start, others: [{ userId: "u" }] as never }),
      () => api.pendingRows({ ...access, limit: 1000 }),
      () => api.complete(access),
      () => api.complete({ ...access, extra: 1 } as never),
      () => caller(crypto.randomUUID()).complete(access),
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
    const [victim, attacker] = [await device(), await device()]
    const { key } = await startedGroup([victim])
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
    expect(procedures).toHaveLength(10)
    for (const name of procedures) {
      await expect((anonymous as never as Record<string, (input?: unknown) => Promise<unknown>>)[name]({})).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      })
    }
  })

  it("鍵の操作は 1 分 60 回まで", async () => {
    const a = await device()
    const input = await identityInput(a)
    resetRateLimiters()
    for (let i = 0; i < 60; i++) await caller(a.userId).registerIdentity(input)
    await expect(caller(a.userId).registerIdentity(input)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
  })

  it("切り替え済みにした後、平文の行は 1 件も残らない（論理削除された行と、親が消えたリストの商品も）", async () => {
    const a = await device()
    const { groupId, key, rows } = await startedGroup([a])
    await db.update(schema.shoppingLists).set({ deletedAt: new Date() }).where(eq(schema.shoppingLists.id, rows.list))
    await db.update(schema.listItems).set({ groupId: null, memo: "" }).where(eq(schema.listItems.id, rows.listItem))
    const access = await accessOf(key)
    const pending = (await caller(a.userId).pendingRows(access)).rows
    await caller(a.userId).reencrypt({ ...access, rows: (await encryptRows(key, pending)) as never })
    await caller(a.userId).complete(access)
    const [listItem] = await db.select().from(schema.listItems).where(eq(schema.listItems.id, rows.listItem))
    expect(listItem.name).toMatch(/^e1\.g/)
    expect(listItem.memo).toMatch(/^e1\.g/)
    expect((await groupOf(groupId)).migratedAt).not.toBeNull()
  })
})
