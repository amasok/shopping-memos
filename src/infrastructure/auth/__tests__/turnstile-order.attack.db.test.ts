// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { withEmailHash } from "@/test/userRows"

/**
 * Turnstile を確かめてからアドレスの回数を数える（#248）を壊しにいくテスト（実 DB）
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
 * Turnstile は、非表示のウィジェットのトークンを "ok"、対話型のウィジェットのトークンを "challenge-ok" として、それぞれの secret でだけ通るように差し替える
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const BASE = "http://localhost:3000"
const MIN = 60 * 1000

type Schema = typeof import("@/infrastructure/db/drizzle/schema")

describe.skipIf(!TEST_DB_URL)("Turnstile と回数の順番・ヘッダの偽り（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase<Schema>
  let schema: Schema
  let drizzle: typeof import("drizzle-orm")
  let server: typeof import("../server")
  let Repo: typeof import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository
  let resolveAuthEnv: typeof import("../env").resolveAuthEnv
  const emails: string[] = []

  beforeAll(async () => {
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    drizzle = await import("drizzle-orm")
    server = await import("../server")
    Repo = (await import("@/modules/identity/infrastructure/OtpEventRepository")).OtpEventRepository
    resolveAuthEnv = (await import("../env")).resolveAuthEnv
  })

  afterAll(async () => {
    if (!db) return
    if (emails.length) {
      await db.delete(schema.users).where(drizzle.inArray(schema.users.emailHash, emails.map((e) => emailLookupHash(e)!)))
      const repo = new Repo(db, resolveAuthEnv({}).otpEventHmacKey)
      await db
        .delete(schema.otpEvents)
        .where(drizzle.inArray(schema.otpEvents.emailHash, emails.map((e) => repo.hashEmail(e))))
    }
    await client.end()
  })

  let ipSeq = 0
  /** ほかの db テストのファイル（10.11.*〜10.14.*）と重ならない */
  function newIp() {
    ipSeq++
    return `10.15.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`
  }
  function newEmail() {
    const email = `${crypto.randomUUID()}@example.com`
    emails.push(email)
    return email
  }
  async function register(email: string) {
    await db
      .insert(schema.users)
      .values(withEmailHash({ id: crypto.randomUUID(), email, emailHash: emailLookupHash(email), name: "家族", emailVerifiedFlag: true }))
  }

  function setup() {
    const env = resolveAuthEnv({})
    const repo = new Repo(db, env.otpEventHmacKey)
    const mails: { to: string; otp: string }[] = []
    const notices: { to: string; kind: string }[] = []
    const calls: { fn: string; challenge?: boolean }[] = []
    const clock = Date.now()
    const addressCounts = repo.addressCounts.bind(repo)
    vi.spyOn(repo, "addressCounts").mockImplementation(async (...args) => {
      calls.push({ fn: "addressCounts" })
      return addressCounts(...args)
    })
    const auth = server.createAuth({
      db,
      env,
      emailSender: {
        async sendOtp({ to, otp }) {
          mails.push({ to, otp })
        },
        async sendNotice({ to, notice }) {
          notices.push({ to, kind: notice.kind })
        },
      },
      otpEvents: repo,
      verifyTurnstile: async ({ token, challenge }) => {
        calls.push({ fn: "verifyTurnstile", challenge })
        return challenge ? token === "challenge-ok" : token === "ok"
      },
      alertEmail: "otp-admin@example.com",
      now: () => new Date(clock),
    })

    /** headers に何も足さずに送る（ヘッダを偽るテスト用） */
    async function send(email: string, ip: string, extra: Record<string, string>) {
      const res = await auth.handler(
        new Request(`${BASE}/api/auth${server.SEND_OTP_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-real-ip": ip, ...extra },
          body: JSON.stringify({ email, type: "sign-in" }),
        })
      )
      const text = await res.text()
      let code: string | undefined
      try {
        code = JSON.parse(text).code
      } catch {}
      return { status: res.status, text, code }
    }
    async function seed(email: string, kind: "sent" | "attempted", count: number, ipFor?: (i: number) => string) {
      const rows = Array.from({ length: count }, (_, i) => {
        const ip = ipFor ? ipFor(i) : `198.52.${Math.floor(i / 250)}.${(i % 250) + 1}`
        return {
          id: crypto.randomUUID(),
          emailHash: repo.hashEmail(email),
          ip,
          ipHash: repo.hashIp(ip),
          kind,
          createdAt: new Date(clock - (count - i + 1) * MIN),
        }
      })
      await db.insert(schema.otpEvents).values(rows)
    }
    return { calls, mails, notices, send, seed }
  }

  const hidden = (token: string) => ({ "x-turnstile-token": token })
  const widget = (token: string) => ({ "x-turnstile-token": token, "x-turnstile-widget": "challenge" })

  it("challenge を名乗る無効なトークンは、チャレンジの段階でないアドレスでも CHALLENGE_REQUIRED（登録の有無で変わらない）", async () => {
    const t = setup()
    const reg = newEmail()
    const fresh = newEmail()
    await register(reg)
    const a = await t.send(reg, newIp(), widget("bad"))
    const b = await t.send(fresh, newIp(), widget("bad"))
    expect(a.status).toBe(403)
    expect(a.code).toBe("TURNSTILE_CHALLENGE_REQUIRED")
    expect([a.status, a.text]).toEqual([b.status, b.text])
    expect(t.calls).toEqual([
      { fn: "verifyTurnstile", challenge: true },
      { fn: "verifyTurnstile", challenge: true },
    ])
    expect(t.mails).toHaveLength(0)
  })

  it("challenge を名乗る有効な非表示のトークンは、challenge の secret では通らず送れない", async () => {
    const t = setup()
    const email = newEmail()
    const res = await t.send(email, newIp(), widget("ok"))
    expect(res.code).toBe("TURNSTILE_CHALLENGE_REQUIRED")
    expect(t.mails).toHaveLength(0)
    expect(t.calls.map((c) => c.fn)).toEqual(["verifyTurnstile"])
  })

  it("challenge を名乗らない対話型のトークンは、非表示の secret では通らず TURNSTILE_FAILED", async () => {
    const t = setup()
    const res = await t.send(newEmail(), newIp(), hidden("challenge-ok"))
    expect(res.code).toBe("TURNSTILE_FAILED")
    expect(t.mails).toHaveLength(0)
  })

  it("チャレンジの段階でないアドレスに、有効な対話型のトークンを付けても送れる（偽りではなく正しい経路）", async () => {
    const t = setup()
    const email = newEmail()
    const res = await t.send(email, newIp(), widget("challenge-ok"))
    expect(res.status).toBe(200)
    expect(t.mails.map((m) => m.to)).toEqual([email])
    expect(t.notices).toEqual([])
  })

  it("x-turnstile-widget の値が challenge 以外（大文字・空・別の値）は非表示のウィジェットとして扱う", async () => {
    for (const value of ["Challenge", "CHALLENGE", "", " challenge", "challenge ", "invisible", "1"]) {
      const t = setup()
      const res = await t.send(newEmail(), newIp(), { "x-turnstile-token": "ok", "x-turnstile-widget": value })
      // Headers が前後の空白を削る実装なら、"challenge" 扱いになる値がある。そのときは通らないことで分かる
      if (value.trim() === "challenge") {
        expect(res.code).toBe("TURNSTILE_CHALLENGE_REQUIRED")
      } else {
        expect(res.status, `value=${JSON.stringify(value)}`).toBe(200)
        expect(t.calls[0]).toEqual({ fn: "verifyTurnstile", challenge: false })
      }
    }
  })

  it("トークンのヘッダが無い要求は、アドレスの回数を数えずに断る", async () => {
    const t = setup()
    const email = newEmail()
    await t.seed(email, "sent", 20)
    const a = await t.send(email, newIp(), {})
    const b = await t.send(email, newIp(), { "x-turnstile-widget": "challenge" })
    expect(a.code).toBe("TURNSTILE_FAILED")
    expect(b.code).toBe("TURNSTILE_CHALLENGE_REQUIRED")
    expect(t.calls.some((c) => c.fn === "addressCounts")).toBe(false)
    expect(t.notices).toEqual([])
  })

  it("チャレンジの段階で、非表示のトークンが有効なら通知して CHALLENGE_REQUIRED（登録済み・未登録で同じ応答）", async () => {
    const t = setup()
    const reg = newEmail()
    const fresh = newEmail()
    await register(reg)
    await t.seed(reg, "sent", 20)
    await t.seed(fresh, "sent", 20)
    const a = await t.send(reg, newIp(), hidden("ok"))
    const b = await t.send(fresh, newIp(), hidden("ok"))
    expect(a.code).toBe("TURNSTILE_CHALLENGE_REQUIRED")
    expect([a.status, a.text]).toEqual([b.status, b.text])
    expect(t.mails).toHaveLength(0)
  })

  it("通らない要求を何度送っても、本人への通知は 1 通も出ない（本人宛ての通知の悪用）", async () => {
    const t = setup()
    const email = newEmail()
    await register(email)
    await t.seed(email, "sent", 20)
    for (let i = 0; i < 6; i++) {
      await t.send(email, newIp(), hidden("bad"))
      await t.send(email, newIp(), widget("bad"))
      await t.send(email, newIp(), {})
    }
    expect(t.notices).toEqual([])
    expect(t.calls.filter((c) => c.fn === "addressCounts")).toHaveLength(0)
  })

  it("チャレンジの段階のアドレスで、対話型のトークンが通ってもその IP が 1 日の上限なら RATE_LIMITED（IP の上限は引き続き効く）", async () => {
    const t = setup()
    const email = newEmail()
    const ip = newIp()
    await t.seed(email, "sent", 20)
    await t.seed(newEmail(), "sent", server.IP_LIMITS.sendPerDay, () => ip)
    const res = await t.send(email, ip, widget("challenge-ok"))
    expect(res.status).toBe(429)
    expect(res.code).toBe("RATE_LIMITED")
    expect(t.mails).toHaveLength(0)
  })

  it("IP が上限でも、Turnstile が通らない要求は TURNSTILE_FAILED（IP の状態を明かさない順番）", async () => {
    const t = setup()
    const ip = newIp()
    await t.seed(newEmail(), "sent", server.IP_LIMITS.sendPerDay, () => ip)
    const res = await t.send(newEmail(), ip, hidden("bad"))
    expect(res.code).toBe("TURNSTILE_FAILED")
  })
})
