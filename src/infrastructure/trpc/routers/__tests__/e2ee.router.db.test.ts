// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
  deriveAuthKey,
  deriveRecoveryKek,
  deriveWrapKey,
  generateAccountKey,
  generateDataKey,
  generateRecoveryKey,
  hashAuthKey,
  parseRecoveryKey,
  toBase64Url,
  unwrapKeyBytes,
  wrapKeyBytes,
} from "@/modules/e2ee/domain/crypto"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { withEmailHash } from "@/test/userRows"

/**
 * e2ee ルーター（#299 の段階 1）を実 DB で確かめる。鍵は端末と同じ部品（domain/crypto）で作る
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const notify = vi.hoisted(() => vi.fn(async () => {}))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/notifyUserById", () => ({ notifyUserById: notify }))

/** 端末がする鍵の準備 */
async function prepareKeys(userId: string, generation = 1) {
  const [accountKey, dataKey, recovery] = [generateAccountKey(), generateDataKey(), await generateRecoveryKey()]
  const authKey = await deriveAuthKey(accountKey, userId)
  const recoveryContext = { userId, kind: "recovery", ref: "recovery", target: "account", version: generation }
  const wrapForRecovery = async (secret: typeof recovery.secret) =>
    wrapKeyBytes(await deriveRecoveryKek(secret, userId), recoveryContext, accountKey)
  const accountContext = { userId, kind: "account", ref: "account", target: "data", version: generation }
  return {
    accountKey,
    dataKey,
    recovery,
    authKey,
    recoveryContext,
    accountContext,
    wrapForRecovery,
    input: {
      generation,
      authKeyHash: await hashAuthKey(authKey),
      recoveryWrap: await wrapForRecovery(recovery.secret),
      accountWrap: await wrapKeyBytes(await deriveWrapKey(accountKey, userId), accountContext, dataKey),
    },
  }
}

const WRAP = `w1.${toBase64Url(new Uint8Array(60).fill(7))}`
const OTHER_WRAP = `w1.${toBase64Url(new Uint8Array(60).fill(8))}`
const WRONG_AUTH_KEY = toBase64Url(new Uint8Array(32).fill(9))

describe.skipIf(!TEST_DB_URL)("e2ee ルーター（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let e2eeRouter: typeof import("../e2ee").e2eeRouter
  const userIds: string[] = []

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    e2eeRouter = (await import("../e2ee")).e2eeRouter
  })

  beforeEach(() => {
    notify.mockClear()
    resetRateLimiters()
    vi.unstubAllEnvs()
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    if (db && userIds.length) await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds))
  })

  async function newUser() {
    const userId = crypto.randomUUID()
    userIds.push(userId)
    await db.insert(schema.users).values(withEmailHash({ id: userId, email: `${userId}@example.com` }))
    return { userId, caller: e2eeRouter.createCaller({ userId }) }
  }

  async function newUserWithKeys() {
    const user = await newUser()
    const keys = await prepareKeys(user.userId)
    await user.caller.setup(keys.input)
    // 準備の通知は、準備のテストで確かめる
    notify.mockClear()
    return { ...user, keys }
  }

  async function addPasskey(userId: string) {
    const credentialId = toBase64Url(crypto.getRandomValues(new Uint8Array(16)))
    await db.insert(schema.passkeys).values({
      id: crypto.randomUUID(),
      userId,
      credentialID: credentialId,
      publicKey: "k",
      counter: 0,
      deviceType: "multiDevice",
      backedUp: true,
    })
    return credentialId
  }

  const setsOf = (userId: string) =>
    db.select().from(schema.e2eeKeySets).where(drizzle.eq(schema.e2eeKeySets.userId, userId))
  const wrapsOf = (userId: string) =>
    db.select().from(schema.e2eeKeyWraps).where(drizzle.eq(schema.e2eeKeyWraps.userId, userId))

  describe("鍵の準備", () => {
    it("鍵の準備でサーバーに届くのは包みだけ", async () => {
      const { userId, caller } = await newUser()
      expect(await caller.getKeySet()).toBeNull()
      const keys = await prepareKeys(userId)
      expect(await caller.setup(keys.input)).toEqual({ generation: 1 })

      const secrets = [keys.accountKey, keys.dataKey, keys.recovery.secret].map(toBase64Url)
      const [sets, wraps] = [await setsOf(userId), await wrapsOf(userId)]
      for (const secret of [...secrets, keys.recovery.text, keys.authKey]) {
        expect(JSON.stringify([keys.input, sets, wraps])).not.toContain(secret)
      }
      expect(sets).toMatchObject([{ generation: 1, encryptionStartedAt: null, migratedAt: null, resetRequestedAt: null }])
      expect(wraps.map((w) => [w.kind, w.ref, w.target, w.targetVersion]).sort()).toEqual([
        ["account", "account", "data", 1],
        ["recovery", "recovery", "account", 1],
      ])
      expect(wraps.every((w) => w.wrapped.startsWith("w1."))).toBe(true)
    })

    it("復旧キーだけで、getKeySet の包みからデータの鍵を開ける", async () => {
      const { userId, caller, keys } = await newUserWithKeys()
      const view = (await caller.getKeySet())!
      const wrapped = (kind: string) => view.wraps.find((w) => w.kind === kind)!.wrapped
      const secret = (await parseRecoveryKey(keys.recovery.text))!
      const accountKey = await unwrapKeyBytes(await deriveRecoveryKek(secret, userId), keys.recoveryContext, wrapped("recovery"))
      const dataKey = await unwrapKeyBytes(await deriveWrapKey(accountKey, userId), keys.accountContext, wrapped("account"))
      expect(dataKey).toEqual(keys.dataKey)
    })

    it("2 台で同時に鍵を準備するとサーバーの鍵は 1 組", async () => {
      const { userId, caller } = await newUser()
      const devices = await Promise.all(Array.from({ length: 5 }, () => prepareKeys(userId)))
      const results = await Promise.allSettled(devices.map((d) => caller.setup(d.input)))
      const winners = devices.filter((_, i) => results[i].status === "fulfilled")
      expect(winners).toHaveLength(1)
      for (const r of results) {
        if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "CONFLICT", message: "E2EE_KEYS_EXIST" })
      }
      expect((await setsOf(userId))[0].authKeyHash).toBe(winners[0].input.authKeyHash)
      expect((await wrapsOf(userId)).map((w) => w.wrapped).sort()).toEqual(
        [winners[0].input.recoveryWrap, winners[0].input.accountWrap].sort()
      )
    })

    it("新しい鍵の組ができたときだけ、本人に知らせる（送り直し・負けた準備では送らない）", async () => {
      const { userId, caller } = await newUser()
      const { input } = await prepareKeys(userId)
      await caller.setup(input)
      expect(notify).toHaveBeenCalledExactlyOnceWith(userId, expect.any(String), { kind: "e2ee-keys-created" })
      await caller.setup(input)
      await expect(caller.setup((await prepareKeys(userId)).input)).rejects.toMatchObject({ message: "E2EE_KEYS_EXIST" })
      expect(notify).toHaveBeenCalledTimes(1)
    })

    it("応答を受け取れずに同じ準備を送り直すと成功し、行は増えない", async () => {
      const { userId, caller, keys } = await newUserWithKeys()
      expect(await caller.setup(keys.input)).toEqual({ generation: 1 })
      expect(await wrapsOf(userId)).toHaveLength(2)
      // 同じ AK でも復旧キーの包みが違えば、見せた復旧キーは使えないので断る
      await expect(caller.setup({ ...keys.input, recoveryWrap: WRAP })).rejects.toMatchObject({ message: "E2EE_KEYS_EXIST" })
    })

    it("復旧キーの包みのない鍵の組は作れない", async () => {
      const { userId, caller } = await newUser()
      const { input } = await prepareKeys(userId)
      const { recoveryWrap, ...withoutRecovery } = input
      expect(recoveryWrap).toBeDefined()
      await expect(caller.setup(withoutRecovery as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
      expect(await setsOf(userId)).toHaveLength(0)
      expect(await wrapsOf(userId)).toHaveLength(0)
    })

    it("途中で断られたら、鍵の組も包みも残らない（本人のでないパスキー・違う世代）", async () => {
      const { userId, caller } = await newUser()
      const other = await newUser()
      const { input } = await prepareKeys(userId)
      const passkeyWraps = [{ credentialId: await addPasskey(other.userId), wrapped: WRAP }]
      await expect(caller.setup({ ...input, passkeyWraps })).rejects.toMatchObject({ message: "E2EE_PASSKEY_NOT_FOUND" })
      await expect(caller.setup({ ...input, generation: 2 })).rejects.toMatchObject({ message: "E2EE_KEY_OUTDATED" })
      expect(await setsOf(userId)).toHaveLength(0)
      expect(await wrapsOf(userId)).toHaveLength(0)
    })

    it("自分のパスキーの包みも一緒に入れられる", async () => {
      const { userId, caller } = await newUser()
      const credentialId = await addPasskey(userId)
      const { input } = await prepareKeys(userId)
      await caller.setup({ ...input, passkeyWraps: [{ credentialId, wrapped: WRAP }] })
      expect((await caller.getKeySet())!.wraps.find((w) => w.kind === "passkey")).toMatchObject({
        ref: credentialId,
        target: "account",
        targetVersion: 1,
        wrapped: WRAP,
      })
    })

    it("作り直しの後（鍵が空で世代 2）は、世代 2 の準備だけを受け付ける", async () => {
      const { userId, caller } = await newUser()
      await db.insert(schema.e2eeKeySets).values({ userId, generation: 2 })
      expect(await caller.getKeySet()).toMatchObject({ generation: 2, ready: false, wraps: [] })
      await expect(caller.startEncryption()).rejects.toMatchObject({ message: "E2EE_NO_KEYS" })
      await expect(caller.setup((await prepareKeys(userId, 1)).input)).rejects.toMatchObject({ message: "E2EE_KEY_OUTDATED" })
      expect(await caller.setup((await prepareKeys(userId, 2)).input)).toEqual({ generation: 2 })
      expect((await caller.getKeySet())!).toMatchObject({ generation: 2, ready: true })
      expect((await wrapsOf(userId)).map((w) => w.targetVersion)).toEqual([2, 2])
    })
  })

  describe("画面の利用者とログイン中の利用者", () => {
    const refused = { code: "UNAUTHORIZED", message: "SESSION_USER_CHANGED" }

    it("違えば、鍵の準備を断り、行も通知も残さない。同じなら準備できる", async () => {
      const { userId, caller } = await newUser()
      const { input } = await prepareKeys(userId)
      await expect(caller.setup({ ...input, expectedUserId: crypto.randomUUID() })).rejects.toMatchObject(refused)
      expect(await setsOf(userId)).toHaveLength(0)
      expect(await wrapsOf(userId)).toHaveLength(0)
      expect(notify).not.toHaveBeenCalled()
      expect(await caller.setup({ ...input, expectedUserId: userId })).toEqual({ generation: 1 })
    })

    it("違えば、authKey が正しくても、包みの変更と申し込みの取り消しを断る", async () => {
      const { userId, caller, keys } = await newUserWithKeys()
      const credentialId = await addPasskey(userId)
      await caller.addWrap({ authKey: keys.authKey, credentialId, wrapped: WRAP, expectedUserId: userId })
      notify.mockClear()
      const before = await wrapsOf(userId)
      const wrapId = before.find((w) => w.kind === "passkey")!.id
      const other = { authKey: keys.authKey, expectedUserId: crypto.randomUUID() }
      const otherPasskey = await addPasskey(userId)
      await expect(caller.addWrap({ ...other, credentialId: otherPasskey, wrapped: WRAP })).rejects.toMatchObject(refused)
      await expect(caller.replaceRecovery({ ...other, wrapped: WRAP })).rejects.toMatchObject(refused)
      await expect(caller.deleteWrap({ ...other, wrapId })).rejects.toMatchObject(refused)
      await expect(caller.cancelReset(other)).rejects.toMatchObject(refused)
      expect(await wrapsOf(userId)).toEqual(before)
      expect(notify).not.toHaveBeenCalled()
    })
  })

  describe("読める範囲", () => {
    it("鍵の包みは本人の分だけ読める", async () => {
      const a = await newUserWithKeys()
      const b = await newUserWithKeys()
      const view = (await a.caller.getKeySet())!
      expect(view.wraps.map((w) => w.wrapped).sort()).toEqual([a.keys.input.recoveryWrap, a.keys.input.accountWrap].sort())
      expect(JSON.stringify(view)).not.toContain(b.keys.input.recoveryWrap)
    })

    it("authKey のハッシュは返さない", async () => {
      const { caller, keys } = await newUserWithKeys()
      const text = JSON.stringify(await caller.getKeySet())
      expect(text).not.toContain(keys.input.authKeyHash)
      expect(text).not.toContain("authKey")
    })

    it("ログインしていなければ、どの手続きも断る", async () => {
      const guest = e2eeRouter.createCaller({})
      const { input } = await prepareKeys(crypto.randomUUID())
      const authKey = WRONG_AUTH_KEY
      for (const call of [
        () => guest.getKeySet(),
        () => guest.setup(input),
        () => guest.addWrap({ authKey, credentialId: "c", wrapped: WRAP }),
        () => guest.replaceRecovery({ authKey, wrapped: WRAP }),
        () => guest.deleteWrap({ authKey, wrapId: crypto.randomUUID() }),
        () => guest.startEncryption(),
      ]) {
        await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
      }
    })
  })

  describe("包みの変更", () => {
    it("鍵を持たない人は復旧キーの包みを差し替えられない", async () => {
      const { userId, caller, keys } = await newUserWithKeys()
      const other = await newUserWithKeys()
      const before = await wrapsOf(userId)
      await expect(caller.replaceRecovery({ wrapped: WRAP } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
      // 違う値・ほかの人の authKey・サーバーに置いてあるハッシュそのもの
      for (const authKey of [WRONG_AUTH_KEY, other.keys.authKey, keys.input.authKeyHash]) {
        await expect(caller.replaceRecovery({ authKey, wrapped: WRAP })).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "E2EE_AUTH_KEY_INVALID",
        })
      }
      expect(await wrapsOf(userId)).toEqual(before)
      expect(notify).not.toHaveBeenCalled()
    })

    it("違う authKey では、パスキーの包みの追加も削除もできない", async () => {
      const { userId, caller, keys } = await newUserWithKeys()
      const credentialId = await addPasskey(userId)
      await expect(caller.addWrap({ authKey: WRONG_AUTH_KEY, credentialId, wrapped: WRAP })).rejects.toMatchObject({
        message: "E2EE_AUTH_KEY_INVALID",
      })
      await caller.addWrap({ authKey: keys.authKey, credentialId, wrapped: WRAP })
      const wrapId = (await caller.getKeySet())!.wraps.find((w) => w.kind === "passkey")!.id
      await expect(caller.deleteWrap({ authKey: WRONG_AUTH_KEY, wrapId })).rejects.toMatchObject({
        message: "E2EE_AUTH_KEY_INVALID",
      })
      expect((await caller.getKeySet())!.wraps).toHaveLength(3)
    })

    it("復旧キーを作り直すと古い包みは論理削除される", async () => {
      const { userId, caller, keys } = await newUserWithKeys()
      const next = await generateRecoveryKey()
      const wrapped = await keys.wrapForRecovery(next.secret)
      await caller.replaceRecovery({ authKey: keys.authKey, wrapped })

      const recovery = (await wrapsOf(userId)).filter((w) => w.kind === "recovery")
      expect(recovery).toHaveLength(2)
      const old = recovery.find((w) => w.wrapped === keys.input.recoveryWrap)!
      expect(old.deletedAt).toBeInstanceOf(Date)
      const active = (await caller.getKeySet())!.wraps.filter((w) => w.kind === "recovery")
      expect(active.map((w) => w.wrapped)).toEqual([wrapped])
      // 新しい復旧キーで開け、古い復旧キーでは開けない
      const openWith = async (secret: typeof next.secret) =>
        unwrapKeyBytes(await deriveRecoveryKek(secret, userId), keys.recoveryContext, active[0].wrapped)
      expect(await openWith(next.secret)).toEqual(keys.accountKey)
      await expect(openWith(keys.recovery.secret)).rejects.toMatchObject({ reason: "decrypt" })
      expect(notify).toHaveBeenCalledExactlyOnceWith(userId, expect.any(String), { kind: "e2ee-recovery-replaced" })
    })

    it("同時に復旧キーを作り直しても、使える包みは 1 つ", async () => {
      const { caller, keys } = await newUserWithKeys()
      await Promise.all([WRAP, OTHER_WRAP].map((wrapped) => caller.replaceRecovery({ authKey: keys.authKey, wrapped })))
      expect((await caller.getKeySet())!.wraps.filter((w) => w.kind === "recovery")).toHaveLength(1)
    })

    it("同じパスキーの包みを上書きできない", async () => {
      const { userId, caller, keys } = await newUserWithKeys()
      const credentialId = await addPasskey(userId)
      await caller.addWrap({ authKey: keys.authKey, credentialId, wrapped: WRAP })
      await expect(caller.addWrap({ authKey: keys.authKey, credentialId, wrapped: OTHER_WRAP })).rejects.toMatchObject({
        code: "CONFLICT",
        message: "E2EE_WRAP_EXISTS",
      })
      expect((await wrapsOf(userId)).filter((w) => w.kind === "passkey").map((w) => w.wrapped)).toEqual([WRAP])
      expect(notify).toHaveBeenCalledExactlyOnceWith(userId, expect.any(String), { kind: "e2ee-passkey-added" })
    })

    it("本人のでないパスキーの包みは足せない", async () => {
      const { caller, keys } = await newUserWithKeys()
      const other = await newUser()
      for (const credentialId of [await addPasskey(other.userId), "unknown"]) {
        await expect(caller.addWrap({ authKey: keys.authKey, credentialId, wrapped: WRAP })).rejects.toMatchObject({
          code: "NOT_FOUND",
          message: "E2EE_PASSKEY_NOT_FOUND",
        })
      }
    })

    it("パスキーの包みを消すと論理削除され、また足せる", async () => {
      const { userId, caller, keys } = await newUserWithKeys()
      const credentialId = await addPasskey(userId)
      await caller.addWrap({ authKey: keys.authKey, credentialId, wrapped: WRAP })
      const wrapId = (await caller.getKeySet())!.wraps.find((w) => w.kind === "passkey")!.id
      await caller.deleteWrap({ authKey: keys.authKey, wrapId })
      expect((await wrapsOf(userId)).find((w) => w.id === wrapId)!.deletedAt).toBeInstanceOf(Date)
      expect(notify).toHaveBeenLastCalledWith(userId, expect.any(String), { kind: "e2ee-passkey-removed" })
      await expect(caller.deleteWrap({ authKey: keys.authKey, wrapId })).rejects.toMatchObject({ code: "NOT_FOUND" })
      await caller.addWrap({ authKey: keys.authKey, credentialId, wrapped: OTHER_WRAP })
      expect((await caller.getKeySet())!.wraps.find((w) => w.kind === "passkey")!.wrapped).toBe(OTHER_WRAP)
    })

    it("復旧キーと account の包み・ほかの人の包みは消せない", async () => {
      const { caller, keys } = await newUserWithKeys()
      const other = await newUserWithKeys()
      const credentialId = await addPasskey(other.userId)
      await other.caller.addWrap({ authKey: other.keys.authKey, credentialId, wrapped: WRAP })
      const ids = [...(await caller.getKeySet())!.wraps, ...(await other.caller.getKeySet())!.wraps].map((w) => w.id)
      expect(ids).toHaveLength(5)
      for (const wrapId of ids) {
        await expect(caller.deleteWrap({ authKey: keys.authKey, wrapId })).rejects.toMatchObject({
          message: "E2EE_WRAP_NOT_FOUND",
        })
      }
      expect((await caller.getKeySet())!.wraps).toHaveLength(2)
      expect((await other.caller.getKeySet())!.wraps).toHaveLength(3)
    })

    it("鍵のない利用者は包みを足せない", async () => {
      const { userId, caller } = await newUser()
      const credentialId = await addPasskey(userId)
      await expect(caller.addWrap({ authKey: WRONG_AUTH_KEY, credentialId, wrapped: WRAP })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "E2EE_NO_KEYS",
      })
    })

    it("包みの追加と差し替えは合わせて 1 日 10 回まで。違う authKey の要求は数えず、削除は止めない", async () => {
      const { userId, caller, keys } = await newUserWithKeys()
      const credentialId = await addPasskey(userId)
      for (let i = 0; i < 25; i++) {
        await expect(caller.replaceRecovery({ authKey: WRONG_AUTH_KEY, wrapped: WRAP })).rejects.toMatchObject({
          code: "FORBIDDEN",
        })
      }
      await caller.addWrap({ authKey: keys.authKey, credentialId, wrapped: WRAP })
      for (let i = 0; i < 9; i++) await caller.replaceRecovery({ authKey: keys.authKey, wrapped: WRAP })
      notify.mockClear()
      const before = await wrapsOf(userId)
      await expect(caller.replaceRecovery({ authKey: keys.authKey, wrapped: OTHER_WRAP })).rejects.toMatchObject({
        code: "TOO_MANY_REQUESTS",
      })
      expect(await wrapsOf(userId)).toEqual(before)
      expect(notify).not.toHaveBeenCalled()

      const wrapId = (await caller.getKeySet())!.wraps.find((w) => w.kind === "passkey")!.id
      await caller.deleteWrap({ authKey: keys.authKey, wrapId })
      expect((await caller.getKeySet())!.wraps).toHaveLength(2)
    })

    it("同じ IP からは、利用者を替えても 1 日 10 回まで", async () => {
      const users = [await newUserWithKeys(), await newUserWithKeys(), await newUserWithKeys()]
      const replace = ({ userId, keys }: (typeof users)[number], clientIp: string) =>
        e2eeRouter.createCaller({ userId, clientIp }).replaceRecovery({ authKey: keys.authKey, wrapped: WRAP })
      for (let i = 0; i < 5; i++) for (const user of users.slice(0, 2)) await replace(user, "192.0.2.1")
      await expect(replace(users[2], "192.0.2.1")).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
      await replace(users[2], "192.0.2.2")
    })

    it("鍵の準備は 1 時間に 20 回まで", async () => {
      const { caller, keys } = await newUserWithKeys()
      for (let i = 0; i < 19; i++) await caller.setup(keys.input)
      await expect(caller.setup(keys.input)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
    })
  })

  describe("暗号化の開始", () => {
    it("何度呼んでも最初の時刻のまま", async () => {
      const { userId, caller } = await newUserWithKeys()
      const first = await caller.startEncryption()
      expect(await caller.startEncryption()).toEqual(first)
      expect((await setsOf(userId))[0].encryptionStartedAt).toEqual(first.encryptionStartedAt)
    })

    it("鍵のない利用者は始められず、行もできない", async () => {
      const { userId, caller } = await newUser()
      await expect(caller.startEncryption()).rejects.toMatchObject({ message: "E2EE_NO_KEYS" })
      expect(await setsOf(userId)).toHaveLength(0)
    })

    it("暗号化を止めるスイッチは始めていない利用者だけを止める", async () => {
      const [fresh, migrated] = [await newUserWithKeys(), await newUserWithKeys()]
      const { encryptionStartedAt } = await migrated.caller.startEncryption()
      await db
        .update(schema.e2eeKeySets)
        .set({ migratedAt: new Date() })
        .where(drizzle.eq(schema.e2eeKeySets.userId, migrated.userId))

      // 書き間違いでも止まる（#388）
      for (const value of ["off", "OFF ", "false"]) {
        vi.stubEnv("E2EE_START_ENCRYPTION", value)
        await expect(fresh.caller.startEncryption()).rejects.toMatchObject({
          code: "PRECONDITION_FAILED",
          message: "E2EE_START_ENCRYPTION_OFF",
        })
      }
      expect((await setsOf(fresh.userId))[0].encryptionStartedAt).toBeNull()
      expect(await migrated.caller.startEncryption()).toEqual({ encryptionStartedAt })
    })
  })

  it("断ったときのエラーとログに authKey が入らない", async () => {
    const { logTrpcError } = await import("../../logError")
    const { caller, keys } = await newUserWithKeys()
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubEnv("NODE_ENV", "development")
    const errors = [
      // 形は正しいが、本人のでないパスキー・違う形の包み・余計な値・長すぎる authKey
      await caller.addWrap({ authKey: keys.authKey, credentialId: "unknown", wrapped: WRAP }).catch((e) => e),
      await caller.addWrap({ authKey: keys.authKey, credentialId: "unknown", wrapped: "x" }).catch((e) => e),
      await caller.replaceRecovery({ authKey: keys.authKey, wrapped: WRAP, extra: keys.authKey } as never).catch((e) => e),
      await caller.replaceRecovery({ authKey: `${keys.authKey}A`, wrapped: WRAP }).catch((e) => e),
    ]
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error)
      logTrpcError({ path: "e2ee.addWrap", error })
      const dump = `${error.message}${error.stack}${JSON.stringify(error)}${JSON.stringify(error.cause)}${error.cause?.message}`
      expect(dump).not.toContain(keys.authKey)
    }
    expect(log).toHaveBeenCalledTimes(errors.length)
    expect(log.mock.calls.flat().join("\n")).not.toContain(keys.authKey)
    log.mockRestore()
  })
})
