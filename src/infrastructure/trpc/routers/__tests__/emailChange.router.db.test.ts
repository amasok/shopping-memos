// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { memberProof, sealGroupKey } from "@/modules/e2ee/domain/crypto"
import type { createAccountDeletions } from "@/test/accountDeletionDb"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { accessOf, applicant } from "@/test/groupKeyDevice"
import { createNotices } from "@/test/noticesDb"
import { withEmailHash } from "@/test/userRows"

/**
 * ログイン用のメールアドレスの変更（#462 の段階 1）を実 DB で確かめる。ログインと重なる分は email-change-login.db.test.ts
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

type Otp = { to: string; otp: string; type: string }
type Notice = { to: string; notice: { kind: string } }

/** 送る所（EmailSender）だけを差し替え、送信数の記録と、失敗の扱いは本物を通す */
const mail = vi.hoisted(() => ({
  codes: [] as { to: string; otp: string; type: string }[],
  notices: [] as { to: string; notice: { kind: string } }[],
  isBroken: false,
  tasks: [] as Promise<unknown>[],
}))
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  after: (task: Promise<unknown> | (() => unknown)) => {
    mail.tasks.push(Promise.resolve(typeof task === "function" ? task() : task))
  },
}))
vi.mock("@/infrastructure/auth/email", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createEmailSender: () => ({
    async sendOtp(input: Otp) {
      if (mail.isBroken) throw new Error("send failed")
      mail.codes.push(input)
    },
    async sendNotice(input: Notice) {
      if (mail.isBroken) throw new Error("send failed")
      mail.notices.push(input)
    },
  }),
}))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/groupInviteMail", () => ({ sendGroupInviteMail: vi.fn(async () => "sent") }))

const MIN = 60 * 1000
const DAY = 24 * 60 * MIN
const IP = "203.0.113.77"

interface Person {
  userId: string
  sessionId: string
}

const emailOf = (userId: string) => `${userId}@example.com`
const newAddress = () => `new-${crypto.randomUUID()}@example.com`
/** 合わないコード */
const wrong = (code: string) => (code === "000000" ? "000001" : "000000")
const refused = (code: string) => ({ message: `EMAIL_CHANGE_${code}` })

describe.skipIf(!TEST_DB_URL)("emailChange ルーター（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let router: typeof import("../emailChange").emailChangeRouter
  let invites: typeof import("../groupInvites").groupInvitesRouter
  let deletionRouter: typeof import("../accountDeletion").accountDeletionRouter
  let makeRepository: (
    db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  ) => import("@/modules/identity/infrastructure/repositories/DrizzleEmailChangeRepository").DrizzleEmailChangeRepository
  /** ルーターの db は接続が 1 本なので、同時の処理はこちらで流す */
  let pool: import("postgres").Sql
  let poolDb: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>
  let deletions: ReturnType<typeof createAccountDeletions>
  let notices: ReturnType<typeof createNotices>
  const departedHashes: string[] = []

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    router = (await import("../emailChange")).emailChangeRouter
    invites = (await import("../groupInvites")).groupInvitesRouter
    deletionRouter = (await import("../accountDeletion")).accountDeletionRouter
    const env = (await import("@/infrastructure/auth/env")).resolveAuthEnv(process.env)
    const { createOtpIdentifiers } = await import("@/infrastructure/auth/otpIdentifier")
    const { createEmailChangeCodeHasher } = await import("@/infrastructure/auth/emailChangeMail")
    const { DrizzleEmailChangeRepository } = await import(
      "@/modules/identity/infrastructure/repositories/DrizzleEmailChangeRepository"
    )
    makeRepository = (on) =>
      new DrizzleEmailChangeRepository(on, {
        identifiers: createOtpIdentifiers(env.otpEventHmacKey),
        hashCode: createEmailChangeCodeHasher(env.secret),
      })
    const postgres = (await import("postgres")).default
    pool = postgres(TEST_DB_URL!, { max: 12, prepare: false, onnotice: () => {} })
    poolDb = (await import("drizzle-orm/postgres-js")).drizzle(pool, { schema }) as never
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(db)
    notices = createNotices(db)
  })
  beforeEach(() => {
    resetRateLimiters()
    mail.codes.length = 0
    mail.notices.length = 0
    mail.isBroken = false
  })
  afterEach(async () => {
    await settled()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  afterAll(async () => {
    if (!db) return
    if (departedHashes.length) {
      await db.delete(schema.emailChanges).where(drizzle.inArray(schema.emailChanges.emailHash, departedHashes))
    }
    await fixture.cleanup()
    await pool.end()
  })

  const eq = (...args: Parameters<typeof drizzle.eq>) => drizzle.eq(...args)

  /** 応答と切り離した仕事（メール・プッシュ）が全部終わるまで待つ */
  async function settled(): Promise<void> {
    while (mail.tasks.length > 0) await Promise.all(mail.tasks.splice(0))
  }
  /** Date だけを進める */
  const advance = (ms: number) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms })

  async function login(userId: string): Promise<Person> {
    const sessionId = crypto.randomUUID()
    await db
      .insert(schema.authSessions)
      .values({ id: sessionId, token: sessionId, userId, expiresAt: new Date(Date.now() + 30 * DAY) })
    return { userId, sessionId }
  }
  const person = async () => login(await fixture.user())

  const caller = ({ userId, sessionId }: Person, { age = 0, ip = IP } = {}) =>
    router.createCaller({ userId, sessionId, sessionCreatedAt: new Date(Date.now() - age), clientIp: ip })
  async function start(who: Person, newEmail: string, over: { age?: number; ip?: string } = {}) {
    const result = await caller(who, over).start({ expectedUserId: who.userId, newEmail })
    await settled()
    return result
  }
  async function confirm(who: Person, newEmail: string, code: string) {
    const result = await caller(who).confirm({ expectedUserId: who.userId, newEmail, code })
    await settled()
    return result
  }
  const codesTo = (email: string) => mail.codes.filter(({ to }) => to === email).map(({ otp }) => otp)
  async function codeFor(who: Person, newEmail: string): Promise<string> {
    await start(who, newEmail)
    const code = codesTo(newEmail).at(-1)
    if (!code) throw new Error("コードが送られていません")
    return code
  }
  async function change(who: Person, newEmail = newAddress()): Promise<string> {
    await confirm(who, newEmail, await codeFor(who, newEmail))
    return newEmail
  }

  async function userOf(userId: string) {
    const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId))
    return user
  }
  const sessionsOf = async (userId: string) =>
    (await db.select().from(schema.authSessions).where(eq(schema.authSessions.userId, userId))).map(({ id }) => id).sort()
  const changesOf = (userId: string) => db.select().from(schema.emailChanges).where(eq(schema.emailChanges.userId, userId))

  describe("コードを送る", () => {
    it("新しいアドレスにだけコードが届き、アドレスもほかの端末のセッションも変わらない", async () => {
      const who = await person()
      const other = await login(who.userId)
      const newEmail = newAddress()
      const before = await userOf(who.userId)
      expect(await start(who, newEmail.toUpperCase())).toEqual({ success: true })
      expect(mail.codes).toEqual([{ to: newEmail, otp: expect.stringMatching(/^\d{6}$/), type: "change-email" }])
      expect(await userOf(who.userId)).toEqual(before)
      expect(await sessionsOf(who.userId)).toEqual([who.sessionId, other.sessionId].sort())
      expect(await changesOf(who.userId)).toEqual([])
      expect(mail.notices).toEqual([])
    })

    it("使われているアドレスでも、使われていないアドレスでも、応答もメールも同じ", async () => {
      const [a, b, owner] = [await person(), await person(), await person()]
      const unused = newAddress()
      const results = [await start(a, emailOf(owner.userId)), await start(b, unused)]
      expect(results[0]).toEqual(results[1])
      const sent = (to: string) => mail.codes.filter((code) => code.to === to).map(({ type }) => type)
      expect(sent(emailOf(owner.userId))).toEqual(["change-email"])
      expect(sent(unused)).toEqual(["change-email"])
      expect(mail.notices).toEqual([])
    })

    it("今と同じアドレスは断り、送らない", async () => {
      const who = await person()
      await expect(start(who, emailOf(who.userId).toUpperCase())).rejects.toMatchObject(refused("SAME"))
      expect(mail.codes).toEqual([])
    })

    it("10 分を過ぎたセッションでは断り、送らない", async () => {
      const who = await person()
      await expect(start(who, newAddress(), { age: 11 * MIN })).rejects.toMatchObject({ message: "SESSION_NOT_FRESH" })
      expect(mail.codes).toEqual([])
    })

    it("ログアウトさせられたセッションでは断り、送らない", async () => {
      const who = await person()
      await db.delete(schema.authSessions).where(eq(schema.authSessions.id, who.sessionId))
      await expect(start(who, newAddress())).rejects.toMatchObject({ code: "UNAUTHORIZED" })
      expect(mail.codes).toEqual([])
    })

    it("60 秒以内にもう一度送ると断り、メールは増えず、前のコードは使える", async () => {
      const who = await person()
      const newEmail = newAddress()
      const code = await codeFor(who, newEmail)
      advance(59 * 1000)
      await expect(start(who, newEmail)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", ...refused("RESEND_TOO_SOON") })
      expect(mail.codes).toHaveLength(1)
      await confirm(who, newEmail, code)
      expect((await userOf(who.userId)).email).toBe(newEmail)
    })

    it("新しいコードを送ると、前のコードは使えない", async () => {
      const who = await person()
      const [first, second] = [newAddress(), newAddress()]
      const old = await codeFor(who, first)
      advance(MIN)
      const code = await codeFor(who, second)
      await expect(confirm(who, first, old)).rejects.toMatchObject(refused("INVALID_CODE"))
      await confirm(who, second, code)
      expect((await userOf(who.userId)).email).toBe(second)
    })

    it("1 人が 24 時間に 6 回目を送ると断り、送らない", async () => {
      const who = await person()
      for (let i = 0; i < 5; i++) {
        await start(who, newAddress(), { ip: `203.0.113.${i}` })
        advance(MIN)
      }
      await expect(start(who, newAddress(), { ip: "203.0.113.6" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
      expect(mail.codes).toHaveLength(5)
    })

    it("宛先の上限を超えると送らないが、その後の応答も送ったときと同じで、前に送ったコードは使えなくなる", async () => {
      const shared = newAddress()
      for (let i = 0; i < 5; i++) await start(await person(), shared, { ip: `203.0.113.${i}` })
      expect(codesTo(shared)).toHaveLength(5)

      const [limited, normal] = [await person(), await person()]
      const mine = newAddress()
      const old = await codeFor(limited, mine)
      await start(normal, newAddress())
      advance(MIN)
      const results = [await start(limited, shared), await start(normal, newAddress())]
      expect(results[0]).toEqual(results[1])
      expect(codesTo(shared)).toHaveLength(5)
      for (const who of [limited, normal]) {
        await expect(start(who, shared)).rejects.toMatchObject(refused("RESEND_TOO_SOON"))
      }
      // 前のコードは入れ替わっている。まちがえたときの応答も、3 回まで同じ
      await expect(confirm(limited, mine, old)).rejects.toMatchObject(refused("INVALID_CODE"))
      await expect(confirm(limited, shared, "000000")).rejects.toMatchObject(refused("INVALID_CODE"))
      await expect(confirm(limited, shared, "000000")).rejects.toMatchObject(refused("INVALID_CODE"))
      await expect(confirm(limited, shared, "000000")).rejects.toMatchObject(refused("EXPIRED"))
      expect((await userOf(limited.userId)).email).toBe(emailOf(limited.userId))
    })

    it("コードの行のどの列にも、コードとアドレスの平文はない", async () => {
      const who = await person()
      const newEmail = newAddress()
      const code = await codeFor(who, newEmail)
      const rows = await db.execute(drizzle.sql`SELECT * FROM auth_verifications`)
      expect(rows.length).toBeGreaterThan(0)
      const raw = rows.map(({ identifier, value }) => `${identifier} ${value}`).join("\n")
      const values = await db.select({ value: schema.authVerifications.value }).from(schema.authVerifications)
      // 復号した値にも、コードはハッシュでしか入っていない
      const revealed = values.map(({ value }) => value).filter((value) => value.includes(who.sessionId))
      expect(revealed).toHaveLength(1)
      expect(JSON.parse(revealed[0])).toEqual({ codeHash: expect.any(String), attempts: 0, sessionId: who.sessionId })
      expect(JSON.parse(revealed[0]).codeHash).not.toContain(code)
      for (const text of [raw, ...revealed]) {
        expect(text).not.toContain(newEmail)
        expect(text).not.toContain(who.userId)
      }
      expect(raw).not.toContain(who.sessionId)
    })
  })

  describe("コードを確かめて変える", () => {
    it("暗号文と照合用の値が両方新しいアドレスのものになり、ほかの項目は変わらない", async () => {
      const who = await person()
      const before = await userOf(who.userId)
      const newEmail = await change(who)
      const after = await userOf(who.userId)
      expect(after).toEqual({
        ...before,
        email: newEmail,
        emailHash: emailLookupHash(newEmail),
        emailVerifiedFlag: true,
        updatedAt: after.updatedAt,
      })
      const [raw] = await db.execute(drizzle.sql`SELECT email FROM users WHERE id = ${who.userId}`)
      expect(raw.email).toMatch(/^s1\./)
    })

    it("変えた記録が 1 行増え、どの列にも前と新しいアドレスの平文はなく、IP は暗号文になる", async () => {
      const who = await person()
      const newEmail = await change(who)
      expect(await changesOf(who.userId)).toEqual([
        {
          id: expect.any(String),
          userId: who.userId,
          emailHash: null,
          previousEmailHash: emailLookupHash(emailOf(who.userId)),
          ip: IP,
          createdAt: expect.any(Date),
        },
      ])
      const [raw] = await db.execute(drizzle.sql`SELECT * FROM email_changes WHERE user_id = ${who.userId}`)
      expect(raw.ip).toMatch(/^s1\./)
      for (const plain of [newEmail, emailOf(who.userId), IP]) expect(JSON.stringify(raw)).not.toContain(plain)
    })

    it("この端末のセッションだけが残り、ほかの端末のセッションでは何もできない", async () => {
      const who = await person()
      const other = await login(who.userId)
      const stranger = await person()
      await change(who)
      expect(await sessionsOf(who.userId)).toEqual([who.sessionId])
      expect(await sessionsOf(stranger.userId)).toEqual([stranger.sessionId])
      await expect(confirm(other, newAddress(), "123456")).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    })

    it("前のアドレスにメールが 1 通、本人のお知らせが 1 件届き、メールに新しいアドレスはない", async () => {
      const who = await person()
      const newEmail = await change(who)
      expect(mail.notices).toEqual([
        { to: emailOf(who.userId), notice: { kind: "email-changed", changedAt: expect.any(Date) } },
      ])
      expect(JSON.stringify(mail.notices)).not.toContain(newEmail)
      expect(await notices.kindsOf(who.userId)).toEqual(["email_changed"])
    })

    it("コードと知らせのメールを、送信数の監視に数える", async () => {
      const count = async () =>
        (await db.select().from(schema.otpEvents).where(eq(schema.otpEvents.kind, "passkey_notified"))).length
      const who = await person()
      const before = await count()
      await change(who)
      expect(await count()).toBe(before + 2)
    })

    it("メールを送れなくても、アドレスは変わり、成功を返す", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      const who = await person()
      const newEmail = newAddress()
      const code = await codeFor(who, newEmail)
      mail.isBroken = true
      expect(await confirm(who, newEmail, code)).toEqual({ success: true })
      expect((await userOf(who.userId)).email).toBe(newEmail)
      expect(mail.notices).toEqual([])
    })

    it("使ったコードは、もう一度使えない", async () => {
      const who = await person()
      const newEmail = newAddress()
      const code = await codeFor(who, newEmail)
      await confirm(who, newEmail, code)
      await expect(confirm(who, newEmail, code)).rejects.toMatchObject(refused("EXPIRED"))
      expect(await changesOf(who.userId)).toHaveLength(1)
    })

    it("5 分を過ぎたコードでは変わらない", async () => {
      const who = await person()
      const newEmail = newAddress()
      const code = await codeFor(who, newEmail)
      advance(5 * MIN)
      await expect(confirm(who, newEmail, code)).rejects.toMatchObject(refused("EXPIRED"))
      expect((await userOf(who.userId)).email).toBe(emailOf(who.userId))
    })

    it("3 回まちがえると、正しいコードでも変わらない", async () => {
      const who = await person()
      const newEmail = newAddress()
      const code = await codeFor(who, newEmail)
      for (let i = 0; i < 3; i++) {
        await expect(confirm(who, newEmail, wrong(code))).rejects.toMatchObject(refused("INVALID_CODE"))
      }
      await expect(confirm(who, newEmail, code)).rejects.toMatchObject(refused("EXPIRED"))
      expect((await userOf(who.userId)).email).toBe(emailOf(who.userId))
    })

    it("別のアドレスへの変更にも、別の端末のセッションでも、ほかの人にも、コードは使えない", async () => {
      const who = await person()
      const [other, stranger] = [await login(who.userId), await person()]
      const [newEmail, another] = [newAddress(), newAddress()]
      const code = await codeFor(who, newEmail)
      await expect(confirm(who, another, code)).rejects.toMatchObject(refused("INVALID_CODE"))
      await expect(confirm(other, newEmail, code)).rejects.toMatchObject(refused("EXPIRED"))
      await expect(confirm(stranger, newEmail, code)).rejects.toMatchObject(refused("EXPIRED"))
      expect((await userOf(who.userId)).email).toBe(emailOf(who.userId))
      // 始めたセッションでは使える
      await confirm(who, newEmail, code)
      expect((await userOf(who.userId)).email).toBe(newEmail)
    })

    it("使われているアドレスだと、正しいコードを入れた後にだけ分かり、どちらのアドレスも変わらない", async () => {
      const [who, owner] = [await person(), await person()]
      const other = await login(who.userId)
      const taken = emailOf(owner.userId)
      const code = await codeFor(who, taken)
      await expect(confirm(who, taken, wrong(code))).rejects.toMatchObject(refused("INVALID_CODE"))
      await expect(confirm(who, taken, code)).rejects.toMatchObject({ code: "CONFLICT", ...refused("IN_USE") })
      expect((await userOf(who.userId)).email).toBe(emailOf(who.userId))
      expect((await userOf(owner.userId)).email).toBe(taken)
      expect(await sessionsOf(who.userId)).toEqual([who.sessionId, other.sessionId].sort())
      expect(await changesOf(who.userId)).toEqual([])
      expect(await notices.kindsOf(who.userId)).toEqual([])
      expect(mail.notices).toEqual([])
      // コードは使い切っている（くり返し確かめられない）
      await expect(confirm(who, taken, code)).rejects.toMatchObject(refused("EXPIRED"))
    })

    it("記録を書けなければ何も変わらず、知らせも送らず、同じコードでやり直せる", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const jiro = await encrypted.device()
      const who = await login(jiro.userId)
      const other = await login(jiro.userId)
      await inviter(devices[0].userId).invite({ groupId, email: emailOf(jiro.userId) })
      const newEmail = newAddress()
      const code = await codeFor(who, newEmail)
      const name = `fail_change_${jiro.userId.replaceAll("-", "")}`
      await db.execute(
        drizzle.sql.raw(`
          CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
          CREATE TRIGGER ${name} BEFORE INSERT ON email_changes FOR EACH ROW
            WHEN (NEW.user_id = '${jiro.userId}') EXECUTE FUNCTION ${name}();`)
      )
      try {
        await expect(confirm(who, newEmail, code)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" })
      } finally {
        await db.execute(drizzle.sql.raw(`DROP TRIGGER ${name} ON email_changes; DROP FUNCTION ${name}();`))
      }
      await settled()
      expect((await userOf(jiro.userId)).email).toBe(emailOf(jiro.userId))
      expect(await sessionsOf(jiro.userId)).toEqual([who.sessionId, other.sessionId].sort())
      expect(await inviter(jiro.userId).listReceived()).toHaveLength(1)
      expect(mail.notices).toEqual([])
      expect(await notices.kindsOf(jiro.userId)).not.toContain("email_changed")

      await confirm(who, newEmail, code)
      expect((await userOf(jiro.userId)).email).toBe(newEmail)
    })
  })

  describe("同時の操作", () => {
    const requester = (who: Person, newEmail: string, code: string) => ({ ...who, newEmail, code, ip: IP })

    it("まちがった照合を同時に 10 件送っても、照合されるのは 3 件までで、その後は正しいコードでも変わらない", async () => {
      const who = await person()
      const newEmail = newAddress()
      const code = await codeFor(who, newEmail)
      const repository = makeRepository(poolDb)
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => repository.confirm(requester(who, newEmail, wrong(code)), new Date()))
      )
      const reasons = results.map((result) => (result.status === "rejected" ? result.reason.message : "changed"))
      expect(reasons.filter((reason) => reason === "EMAIL_CHANGE_INVALID_CODE")).toHaveLength(3)
      expect(reasons.filter((reason) => reason === "EMAIL_CHANGE_EXPIRED")).toHaveLength(7)
      await expect(confirm(who, newEmail, code)).rejects.toMatchObject(refused("EXPIRED"))
    })

    it("2 人が同時に同じアドレスへ変えると、1 人だけが変わる", async () => {
      const people = [await person(), await person()]
      const newEmail = newAddress()
      const codes = [await codeFor(people[0], newEmail), await codeFor(people[1], newEmail)]
      const repository = makeRepository(poolDb)
      const results = await Promise.allSettled(
        people.map((who, i) => repository.confirm(requester(who, newEmail, codes[i]), new Date()))
      )
      const lost = results.findIndex(({ status }) => status === "rejected")
      expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"])
      expect((results[lost] as PromiseRejectedResult).reason).toMatchObject(refused("IN_USE"))
      expect((await userOf(people[1 - lost].userId)).email).toBe(newEmail)
      expect((await userOf(people[lost].userId)).email).toBe(emailOf(people[lost].userId))
      expect(await sessionsOf(people[lost].userId)).toEqual([people[lost].sessionId])
    })

    it("空きを確かめた後に、ほかの人がそのアドレスで登録しても、一意の制約で断り、コードは使い切る", async () => {
      const who = await person()
      const newEmail = newAddress()
      const code = await codeFor(who, newEmail)
      const id = crypto.randomUUID()
      let changing!: Promise<unknown>
      // まだコミットしていない登録は、空きの確かめでは見えず、書き換えの所で待つ
      await poolDb.transaction(async (tx) => {
        await tx.insert(schema.users).values(withEmailHash({ id, email: newEmail }))
        changing = makeRepository(poolDb).confirm(requester(who, newEmail, code), new Date())
        changing.catch(() => {})
        await waitUntilBlocked(changing)
      })
      try {
        await expect(changing).rejects.toMatchObject(refused("IN_USE"))
        expect((await userOf(who.userId)).email).toBe(emailOf(who.userId))
        expect(await sessionsOf(who.userId)).toEqual([who.sessionId])
        await expect(confirm(who, newEmail, code)).rejects.toMatchObject(refused("EXPIRED"))
      } finally {
        await db.delete(schema.users).where(eq(schema.users.id, id))
      }
    })

    it("退会の実行が先に終わると、変更は断られ、利用者は戻らない", async () => {
      const who = await person()
      const newEmail = newAddress()
      const code = await codeFor(who, newEmail)
      let changing!: Promise<unknown>
      await poolDb.transaction(async (tx) => {
        await tx.delete(schema.users).where(eq(schema.users.id, who.userId))
        changing = makeRepository(poolDb).confirm(requester(who, newEmail, code), new Date())
        changing.catch(() => {})
        await waitUntilBlocked(changing)
      })
      await expect(changing).rejects.toThrow()
      expect(await deletions.exists(who.userId)).toBe(false)
    })
  })

  describe("変わらないもの", () => {
    it("グループの役割・パスキー・鍵の包み・商品はそのまま", async () => {
      const { devices, groupId } = await encrypted.encrypted(2)
      const { userId } = devices[0]
      const who = await login(userId)
      await db.insert(schema.passkeys).values({
        id: crypto.randomUUID(), userId, name: "iPhone", publicKey: "pk", credentialID: crypto.randomUUID(),
        counter: 0, deviceType: "multiDevice", backedUp: true,
      })
      const rows = await fixture.rows(userId, null, "牛乳")
      const kept = async () => ({
        roles: await deletions.rolesOf(groupId),
        passkeys: await db.select().from(schema.passkeys).where(eq(schema.passkeys.userId, userId)),
        keySet: await db.select().from(schema.e2eeKeySets).where(eq(schema.e2eeKeySets.userId, userId)),
        wraps: await db.select().from(schema.e2eeKeyWraps).where(eq(schema.e2eeKeyWraps.userId, userId)),
        identity: await db.select().from(schema.e2eeIdentityKeys).where(eq(schema.e2eeIdentityKeys.userId, userId)),
        groupWraps: await db.select().from(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.userId, userId)),
        rows: await deletions.read(rows),
      })
      const before = await kept()
      await change(who)
      expect(before.roles[userId]).toBe("owner")
      expect(before.groupWraps).toHaveLength(1)
      expect(await kept()).toEqual(before)
    })

    it("退会の猶予中に変えても、申し込みと期限は変わらず、取り消せる", async () => {
      const who = await person()
      await deletions.request(who.userId, [], { executeAfter: new Date(Date.now() + 5 * DAY) })
      const before = await deletions.requestOf(who.userId)
      await change(who)
      expect(await deletions.requestOf(who.userId)).toEqual(before)
      const context = { userId: who.userId, sessionId: who.sessionId, sessionCreatedAt: new Date() }
      vi.stubEnv("VERCEL_ENV", deletions.environment)
      try {
        const cancelled = await deletionRouter.createCaller(context).cancel({ expectedUserId: who.userId })
        expect(cancelled).toEqual({ cancelled: true })
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it("猶予中に変えた人の退会を実行すると、知らせの宛先は新しいアドレスになる", async () => {
      const who = await person()
      await deletions.request(who.userId)
      const newEmail = await change(who)
      const hash = emailLookupHash(newEmail)!
      departedHashes.push(hash)
      expect(await deletions.execute(who.userId)).toEqual({ status: "executed", email: newEmail })
      const kept = await db.select().from(schema.emailChanges).where(eq(schema.emailChanges.emailHash, hash))
      expect(kept).toMatchObject([{ userId: null, previousEmailHash: emailLookupHash(emailOf(who.userId)) }])
    })
  })

  const inviter = (userId: string) => invites.createCaller({ userId, clientIp: IP } as never)

  describe("メールの招待", () => {
    const requestsOf = (groupId: string) =>
      db.select().from(schema.groupJoinRequests).where(eq(schema.groupJoinRequests.groupId, groupId))

    it("前のアドレスあての招待と申し込みは消え、新しいアドレスあての招待は残る（両方に招待があっても）", async () => {
      const [first, second] = [await encrypted.encrypted(1), await encrypted.encrypted(1)]
      const jiro = await encrypted.device()
      const saburo = await encrypted.device()
      const newEmail = newAddress()
      const ownerOf = (group: typeof first) => inviter(group.devices[0].userId)
      await ownerOf(first).invite({ groupId: first.groupId, email: emailOf(jiro.userId) })
      await ownerOf(first).invite({ groupId: first.groupId, email: emailOf(saburo.userId) })
      await ownerOf(second).invite({ groupId: second.groupId, email: newEmail })
      for (const who of [jiro, saburo]) {
        const [invite] = await inviter(who.userId).listReceived()
        await inviter(who.userId).requestJoin({ inviteId: invite.id, ...applicant(who) })
      }

      await change(await login(jiro.userId), newEmail)

      // 招待した人の一覧から、ほかの人の分だけを残して消える
      expect(await ownerOf(first).list({ groupId: first.groupId })).toHaveLength(1)
      expect((await requestsOf(first.groupId)).map(({ userId }) => userId)).toEqual([saburo.userId])
      expect(await ownerOf(first).listRequests({ groupId: first.groupId })).toMatchObject([{ userId: saburo.userId }])

      // 新しいアドレスあての招待が見え、申し込んで承認されると参加できる
      const received = await inviter(jiro.userId).listReceived()
      expect(received).toMatchObject([{ requested: false }])
      await inviter(jiro.userId).requestJoin({ inviteId: received[0].id, ...applicant(jiro) })
      const target = { userId: jiro.userId, publicKey: jiro.identity.publicKey }
      await ownerOf(second).approve({
        ...(await accessOf(second.key)),
        ...target,
        sealed: await sealGroupKey(second.key, target),
        memberProof: await memberProof(second.key, target.userId, target.publicKey),
      })
      expect(await deletions.rolesOf(second.groupId)).toMatchObject({ [jiro.userId]: "member" })
    })

    it("自分が出した招待は残り、招待された人は申し込める", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const jiro = await encrypted.device()
      const owner = devices[0].userId
      await inviter(owner).invite({ groupId, email: emailOf(jiro.userId) })
      await change(await login(owner))
      expect(await inviter(owner).list({ groupId })).toHaveLength(1)
      const [invite] = await inviter(jiro.userId).listReceived()
      await inviter(jiro.userId).requestJoin({ inviteId: invite.id, ...applicant(jiro) })
      expect(await inviter(owner).listRequests({ groupId })).toMatchObject([{ userId: jiro.userId }])
    })
  })
})
