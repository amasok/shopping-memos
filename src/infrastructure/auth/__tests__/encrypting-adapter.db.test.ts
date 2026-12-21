// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { withEmailHash } from "@/test/userRows"

/**
 * メールアドレスを HMAC で引く（#297 の段階 2。data-protection「メールアドレスは HMAC で引く」）を、
 * Better Auth のメールのコードでのログインを通して実 DB で確かめる。書き込みの暗号化を有効にして流す（scripts/test-db.sh）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

type Schema = typeof import("@/infrastructure/db/drizzle/schema")

describe.skipIf(!TEST_DB_URL)("メールアドレスを HMAC で引くログイン（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase<Schema>
  let schema: Schema
  let drizzle: typeof import("drizzle-orm")
  let server: typeof import("../server")
  let Repo: typeof import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository
  let resolveAuthEnv: typeof import("../env").resolveAuthEnv
  const userIds: string[] = []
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
    const found = emails.length
      ? await db
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(drizzle.inArray(schema.users.emailHash, emails.map((e) => emailLookupHash(e)!)))
      : []
    const ids = [...userIds, ...found.map((u) => u.id)]
    if (ids.length) await db.delete(schema.users).where(drizzle.inArray(schema.users.id, ids))
    await client.end()
  })

  let ipSeq = 0
  /** ほかの db テストのファイルと重ならない 10.21.* */
  function newIp() {
    ipSeq++
    return `10.21.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`
  }
  function newEmail() {
    const email = `${crypto.randomUUID()}@example.com`
    emails.push(email)
    return email
  }

  function setup() {
    const env = resolveAuthEnv({})
    const mails: { to: string; otp: string }[] = []
    const auth = server.createAuth({
      db,
      env,
      emailSender: {
        async sendOtp({ to, otp }) {
          mails.push({ to, otp })
        },
        async sendNotice() {},
      },
      otpEvents: new Repo(db, env.otpEventHmacKey),
      verifyTurnstile: async () => true,
    })
    /** コードを送ってログインし、ログインしたユーザーを返す */
    async function login(email: string) {
      const ip = newIp()
      const headers = new Headers({ "x-real-ip": ip, "x-turnstile-token": "ok" })
      await auth.api.sendVerificationOTP({ body: { email, type: "sign-in" }, headers })
      const otp = [...mails].reverse().find((m) => m.to === email.trim().toLowerCase())!.otp
      const res = await auth.api.signInEmailOTP({ body: { email, otp }, headers: new Headers({ "x-real-ip": ip }) })
      return res.user as { id: string } & Record<string, unknown>
    }
    return { login }
  }

  /** 列の型を通さずに読む（DB に入っている値そのもの） */
  async function rawUser(id: string) {
    const rows = await db.execute<{ email: string; email_hash: string | null }>(
      drizzle.sql`SELECT email, email_hash FROM users WHERE id = ${id}`
    )
    return rows[0]
  }

  /** そのアドレスの HMAC を持つユーザー（新しく作られていれば 1 件増える） */
  async function usersWithHash(email: string) {
    const rows = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(drizzle.eq(schema.users.emailHash, emailLookupHash(email)!))
    return rows.map((r) => r.id)
  }

  it("メールのコードでログインすると、暗号化されたメールのユーザーが見つかる", async () => {
    const email = newEmail()
    const id = crypto.randomUUID()
    userIds.push(id)
    await db.insert(schema.users).values(withEmailHash({ id, email, emailHash: emailLookupHash(email), name: "花子" }))
    expect((await rawUser(id)).email).toMatch(/^s1\.1\./)

    const user = await setup().login(email)
    expect(user.id).toBe(id)
    expect(await usersWithHash(email)).toEqual([id])
  })

  it("大文字の入ったアドレスでも同じユーザーが見つかる", async () => {
    const email = newEmail()
    const id = crypto.randomUUID()
    userIds.push(id)
    await db.insert(schema.users).values(withEmailHash({ id, email, emailHash: emailLookupHash(email), name: "" }))

    const user = await setup().login(` ${email.toUpperCase()} `)
    expect(user.id).toBe(id)
  })

  it("新しいユーザーを作ると email_hash も書く", async () => {
    const email = newEmail()
    const user = await setup().login(email)
    userIds.push(user.id)

    const raw = await rawUser(user.id)
    expect(raw.email_hash).toBe(emailLookupHash(email))
    expect(raw.email).toMatch(/^s1\.1\./)
    expect(raw.email).not.toContain(email)
    // 読むと元のアドレスに戻る
    const [row] = await db.select({ email: schema.users.email }).from(schema.users).where(drizzle.eq(schema.users.id, user.id))
    expect(row.email).toBe(email)
    // email_hash は応答に返さない
    expect(user).not.toHaveProperty("emailHash")
  })

  it("email_hash のない平文の email の行にはログインしても一致せず、email_hash で引ける別のユーザーになる（段階 4）", async () => {
    const email = newEmail()
    const id = crypto.randomUUID()
    userIds.push(id)
    // 書き戻しの前の形の行。email_hash は NOT NULL なので別の値を入れる
    await db.execute(
      drizzle.sql`INSERT INTO users (id, email, email_hash, name, email_verified_flag) VALUES (${id}, ${email}, ${`other-${id}`}, '', true)`
    )

    const user = await setup().login(email)
    userIds.push(user.id)
    expect(user.id).not.toBe(id)
    expect(await usersWithHash(email)).toEqual([user.id])
  })

  it("同じアドレスの HMAC を持つユーザーは 2 人作れない", async () => {
    const email = newEmail()
    const first = crypto.randomUUID()
    const second = crypto.randomUUID()
    userIds.push(first, second)
    await db.insert(schema.users).values(withEmailHash({ id: first, email, emailHash: emailLookupHash(email), name: "" }))
    // 暗号文は毎回違うので users.email の一意の制約では止まらない。email_hash の一意のインデックスで止まる
    await expect(
      db.insert(schema.users).values(withEmailHash({ id: second, email, emailHash: emailLookupHash(email), name: "" }))
    ).rejects.toMatchObject({ cause: { constraint_name: "users_email_hash_idx" } })
    const rows = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(drizzle.eq(schema.users.emailHash, emailLookupHash(email)!))
    expect(rows.map((r) => r.id)).toEqual([first])
  })
})
