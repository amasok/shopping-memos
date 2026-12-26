// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import type { createAccountDeletions } from "@/test/accountDeletionDb"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"

/**
 * 期限を過ぎた退会が、ログインと同期のついでの掃除で実行されること（#360 の段階 3）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const mails = vi.hoisted(() => [] as { to: string; kind: string }[])
const record = vi.hoisted(() => async (to: string, _label: string, notice: { kind: string }) => {
  mails.push({ to, kind: notice.kind })
})
vi.mock("@/infrastructure/auth/notifyUserById", () => ({
  notifyUserById: record,
  notifyUsersById: async (userIds: string[], label: string, notice: { kind: string }) => {
    for (const userId of userIds) await record(userId, label, notice)
  },
  notifyByEmail: record,
}))

const DAY = 24 * 60 * 60 * 1000
const ORIGIN = "http://localhost:3000"
const ENVIRONMENT = "test-deletion-purge"

describe.skipIf(!TEST_DB_URL)("掃除での退会の実行（実 DB）", () => {
  let client: import("postgres").Sql
  let makeDb: () => import("@/infrastructure/db/drizzle/client").DrizzleDB
  let db: ReturnType<typeof makeDb>
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let fixture: ReturnType<typeof createE2eeFixture>
  let deletions: ReturnType<typeof createAccountDeletions>
  let purge: typeof import("../infrastructure/authRecordPurge")
  const loginEmails: string[] = []

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    const pg = await import("drizzle-orm/postgres-js")
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    client = postgres(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
    makeDb = () => pg.drizzle(client, { schema })
    db = makeDb()
    fixture = createE2eeFixture(db)
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(db, ENVIRONMENT)
    purge = await import("../infrastructure/authRecordPurge")
  })
  beforeEach(() => {
    vi.stubEnv("VERCEL_ENV", ENVIRONMENT)
    resetRateLimiters()
    mails.length = 0
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    // 残した申し込みを、次のテストの掃除で実行しない
    await db?.delete(schema.accountDeletions).where(drizzle.eq(schema.accountDeletions.environment, ENVIRONMENT))
  })
  afterAll(async () => {
    if (!db) return
    const hashes = loginEmails.map((email) => emailLookupHash(email)!)
    if (hashes.length > 0) {
      await db.delete(schema.users).where(drizzle.inArray(schema.users.emailHash, hashes))
      await deletions.removeLoginEvents(hashes)
      const { OtpEventRepository } = await import("../infrastructure/OtpEventRepository")
      const { resolveAuthEnv } = await import("@/infrastructure/auth/env")
      const events = new OtpEventRepository(db, resolveAuthEnv({}).otpEventHmacKey)
      await db
        .delete(schema.otpEvents)
        .where(drizzle.inArray(schema.otpEvents.emailHash, loginEmails.map((email) => events.hashEmail(email))))
    }
    await fixture.cleanup()
    await client.end()
  })

  const emailOf = (userId: string) => `${userId}@example.com`
  const run = () => purge.purgeAuthRecords(db, new Date())

  it("期限を過ぎた人だけが消え、申し込んでいない人・期限の前の人・取り消した人・別の環境で申し込んだ人は残る", async () => {
    const users = {
      due: await fixture.user(), none: await fixture.user(), early: await fixture.user(),
      cancelled: await fixture.user(), elsewhere: await fixture.user(),
    }
    const rows = new Map<string, Awaited<ReturnType<typeof fixture.rows>>>()
    for (const userId of Object.values(users)) rows.set(userId, await fixture.rows(userId, null, "牛乳"))
    await deletions.request(users.due)
    // 申し込みから 6 日
    await deletions.request(users.early, [], { executeAfter: new Date(Date.now() + DAY) })
    await deletions.request(users.cancelled)
    const { DrizzleAccountDeletionRepository } = await import("../infrastructure/repositories/DrizzleAccountDeletionRepository")
    expect(await new DrizzleAccountDeletionRepository(db, () => ENVIRONMENT).cancel(users.cancelled)).toBe(true)
    await deletions.request(users.elsewhere, [], { environment: "production" })

    await run()

    expect(await deletions.exists(users.due)).toBe(false)
    expect((await deletions.read(rows.get(users.due)!)).item).toBeUndefined()
    for (const userId of [users.none, users.early, users.cancelled, users.elsewhere]) {
      expect(await deletions.exists(userId)).toBe(true)
      for (const row of Object.values(await deletions.read(rows.get(userId)!))) expect(row).toMatchObject({ userId })
    }
    expect(mails).toEqual([{ to: emailOf(users.due), kind: "account-deletion-executed" }])
  })

  it("1 人の失敗でほかの人の退会は止まらず、次の掃除でやり直す。ログにメールアドレスと利用者 ID は出ない", async () => {
    const [broken, next] = [await fixture.user(), await fixture.user()]
    await deletions.request(broken, [], { executeAfter: new Date(Date.now() - 2 * DAY) })
    await deletions.request(next)
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    await deletions.failingDelete(broken, () => run())
    expect(log).toHaveBeenCalledTimes(1)
    expect([await deletions.exists(broken), await deletions.exists(next)]).toEqual([true, false])
    const lines = log.mock.calls.flat().map(String).join("\n")
    expect(lines).toContain("退会の実行に失敗しました")
    for (const secret of [broken, next, "example.com"]) expect(lines).not.toContain(secret)

    await run()
    expect(await deletions.exists(broken)).toBe(false)
    expect(mails.map(({ to }) => to)).toEqual([emailOf(next), emailOf(broken)])
  })

  it("いちばん古い申し込みが毎回時間切れまでかかって失敗しても、何回かの掃除で後ろの人が実行される", async () => {
    const { executeDueAccountDeletions } = await import("../infrastructure/accountDeletionPurge")
    const [slow, next] = [await fixture.user(), await fixture.user()]
    await deletions.request(slow, [], { executeAfter: new Date(Date.now() - 2 * DAY) })
    await deletions.request(next)
    vi.spyOn(console, "error").mockImplementation(() => {})
    await deletions.failingDelete(slow, async () => {
      // 1 人を試すと 20 秒を過ぎる時計。2 人から選ぶので、60 回続けて外れることはまずない
      for (let i = 0; i < 60 && (await deletions.exists(next)); i++) {
        let time = -10_000
        const clock = () => (time += 10_000)
        await executeDueAccountDeletions(db, { now: new Date(), environment: ENVIRONMENT, clock })
      }
    })
    expect([await deletions.exists(slow), await deletions.exists(next)]).toEqual([true, false])
  })

  it("2 つの掃除が同時に動いても、実行は 1 回で、完了のメールは 1 通", async () => {
    const user = await fixture.user()
    await deletions.request(user)
    await Promise.all([run(), run()])
    expect(await deletions.exists(user)).toBe(false)
    expect(mails).toEqual([{ to: emailOf(user), kind: "account-deletion-executed" }])
  })

  it("申し込みの後に鍵を持つ最後の人になっていたら、消さずに延ばし、本人と残るメンバーに知らせる", async () => {
    const { devices, groupId } = await createEncryptedGroups(db, fixture).encrypted(2)
    const [owner, waiting] = devices.map((device) => device.userId)
    await deletions.request(owner, [{ groupId, action: "transfer", successorId: waiting }])
    const before = Date.now()
    await run()
    expect(await deletions.exists(owner)).toBe(true)
    const postponed = await deletions.requestOf(owner)
    expect(postponed?.executeAfter.getTime()).toBeGreaterThanOrEqual(before + 7 * DAY)
    expect(postponed?.warnedGroupIds).toEqual([groupId])
    expect(mails).toEqual([
      { to: owner, kind: "account-deletion-postponed" },
      { to: waiting, kind: "group-key-loss" },
    ])

    await run()
    expect(await deletions.exists(owner)).toBe(true)
    // 延ばした期限が過ぎた
    await db
      .update(schema.accountDeletions)
      .set({ executeAfter: new Date(before) })
      .where(drizzle.eq(schema.accountDeletions.userId, owner))
    await run()
    expect(await deletions.exists(owner)).toBe(false)
    expect(mails.at(-1)).toEqual({ to: emailOf(owner), kind: "account-deletion-executed" })
  })

  it("ほかの人の同期のついでに消える。実行に失敗しても、その人の同期はいつもどおり応答する", async () => {
    const { syncRouter } = await import("@/infrastructure/trpc/routers/sync")
    const [stuck, departing, other] = [await fixture.user(), await fixture.user(), await fixture.user()]
    const { item } = await fixture.rows(other, null, "牛乳")
    await deletions.request(stuck, [], { executeAfter: new Date(Date.now() - 2 * DAY) })
    await deletions.request(departing)
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const pull = () => syncRouter.createCaller({ userId: other }).pull({ protocolVersion: 4 })
    await deletions.failingDelete(stuck, async () => {
      expect(JSON.stringify(await pull())).toContain(item)
      // 実行の順は毎回違うので、成功と失敗の両方を待つ
      await vi.waitFor(async () => {
        expect(await deletions.exists(departing)).toBe(false)
        expect(log.mock.calls.flat().join("\n")).toContain("退会の実行に失敗しました")
      }, { timeout: 10_000 })
    })
    expect(await deletions.exists(stuck)).toBe(true)

    // 掃除が終わらなくても、同期は待たずに応答する。掃除は 1 日 1 回なので日付を進めるが、最初の文で
    // 止めるので、進めた時刻で消える行はない。最後に使った日時の記録（#299）は掃除ではなく、同期が待つ。
    // 一緒に止めないよう、もう記録した日にしておく
    await db.update(schema.users).set({ lastSeenAt: new Date(Date.now() + DAY) }).where(drizzle.eq(schema.users.id, other))
    const { db: appDb } = await import("@/infrastructure/db/drizzle/client")
    const hang = vi.spyOn(appDb, "delete").mockImplementation((() => ({ where: () => new Promise(() => {}) })) as never)
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DAY })
    try {
      expect(JSON.stringify(await pull())).toContain(item)
      expect(hang).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  describe("同じアドレスでのログイン", () => {
    let ipSeq = 0
    async function setup(
      email = `${crypto.randomUUID()}@example.com`,
      runInBackground?: (task: Promise<unknown>) => void
    ) {
      loginEmails.push(email)
      const server = await import("@/infrastructure/auth/server")
      const { resolveAuthEnv } = await import("@/infrastructure/auth/env")
      const { OtpEventRepository } = await import("../infrastructure/OtpEventRepository")
      const env = { ...resolveAuthEnv({}), baseURL: ORIGIN, trustedOrigins: [ORIGIN] }
      const events = new OtpEventRepository(db, env.otpEventHmacKey)
      // 前のログインから、コードを送り直せる時間がたったことにする
      await db.delete(schema.otpEvents).where(drizzle.eq(schema.otpEvents.emailHash, events.hashEmail(email)))
      let otp = ""
      const auth = server.createAuth({
        // 掃除は DB の接続ごとに 1 日 1 回なので、ログインのたびに掃除が動くように分ける
        db: makeDb(),
        env,
        emailSender: { sendOtp: async (mail) => void (otp = mail.otp), sendNotice: async () => {} },
        otpEvents: events,
        verifyTurnstile: async () => true,
        runInBackground,
      })
      // 10.60.* は、ほかの db テストのファイルと重ならない範囲
      const headers = {
        "content-type": "application/json", origin: ORIGIN, "x-real-ip": `10.60.3.${++ipSeq}`, "x-turnstile-token": "ok",
      }
      const post = (path: string, body: object) =>
        auth.handler(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) }))
      return {
        email,
        async login(): Promise<string> {
          expect((await post(server.SEND_OTP_PATH, { email, type: "sign-in" })).status).toBe(200)
          const response = await post(server.SIGN_IN_OTP_PATH, { email, otp })
          expect(response.status).toBe(200)
          return (await response.json()).user.id
        },
      }
    }

    it("猶予の間は同じアカウントに入り、ログインしただけでは取り消されない", async () => {
      const first = await setup()
      const userId = await first.login()
      const rows = await fixture.rows(userId, null, "牛乳")
      await deletions.request(userId, [], { executeAfter: new Date(Date.now() + DAY) })
      expect(await (await setup(first.email)).login()).toBe(userId)
      expect(await deletions.requestOf(userId)).toBeDefined()
      expect((await deletions.read(rows)).item).toMatchObject({ userId })
    })

    it("ほかの人のログインでも実行され、実行の後は、違う ID の空のアカウントになる", async () => {
      const first = await setup()
      const userId = await first.login()
      const group = await fixture.group(userId)
      await fixture.rows(userId, group, "牛乳")
      await deletions.request(userId)
      await (await setup()).login()
      expect(await deletions.exists(userId)).toBe(false)

      const again = await (await setup(first.email)).login()
      expect(again).not.toBe(userId)
      const items = await db.select().from(schema.items).where(drizzle.eq(schema.items.userId, again))
      const memberships = await db.select().from(schema.groupMembers).where(drizzle.eq(schema.groupMembers.userId, again))
      expect([items, memberships]).toEqual([[], []])
      expect(await deletions.groupOf(group)).toBeUndefined()
    })

    it("退会の実行に失敗しても、ほかの人のログインは成功する", async () => {
      const broken = await fixture.user()
      await deletions.request(broken)
      vi.spyOn(console, "error").mockImplementation(() => {})
      const t = await setup()
      await deletions.failingDelete(broken, async () => {
        expect(await t.login()).toBeTruthy()
      })
      expect(await deletions.exists(broken)).toBe(true)
    })

    it("退会の実行が終わらなくても、ほかの人のログインは待たない", async () => {
      const departing = await fixture.user()
      await deletions.request(departing)
      const tasks: Promise<unknown>[] = []
      const t = await setup(undefined, (task) => void tasks.push(task))
      await db.transaction(async (tx) => {
        // 申し込みの行をつかむと、実行は待たずに飛ばす（skipLocked）。その次の、利用者の行で待たせる
        await tx.select().from(schema.users).where(drizzle.eq(schema.users.id, departing)).for("update")
        expect(await t.login()).toBeTruthy()
        // ログインが終わった今も、裏の実行は終わっていない
        await waitUntilBlocked(Promise.all(tasks))
        expect(await deletions.exists(departing)).toBe(true)
      })
      await Promise.all(tasks)
      expect(await deletions.exists(departing)).toBe(false)
    })
  })
})
