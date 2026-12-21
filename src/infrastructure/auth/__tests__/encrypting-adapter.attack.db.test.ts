// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { withEmailHash } from "@/test/userRows"

/**
 * メールアドレスの HMAC 引き（#297 段階 2）を壊しにいく側の実 DB テスト。
 * 平文の行と email_hash のある行の同居・同時ログイン・email の更新の衝突・トランザクションの中・
 * 呼び出し側が emailHash を差し込む入力
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

type Schema = typeof import("@/infrastructure/db/drizzle/schema")

describe.skipIf(!TEST_DB_URL)("メールの HMAC 引きの攻撃（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase<Schema>
  let schema: Schema
  let drizzle: typeof import("drizzle-orm")
  let server: typeof import("../server")
  let Repo: typeof import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository
  let resolveAuthEnv: typeof import("../env").resolveAuthEnv
  let findUserIdByEmail: typeof import("@/infrastructure/crypto/emailLookup").findUserIdByEmail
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
    findUserIdByEmail = (await import("@/infrastructure/crypto/emailLookup")).findUserIdByEmail
  })

  afterAll(async () => {
    if (!db) return
    const hashes = emails.map((e) => emailLookupHash(e)).filter((h): h is string => h !== null)
    const found = hashes.length
      ? await db.select({ id: schema.users.id }).from(schema.users).where(drizzle.inArray(schema.users.emailHash, hashes))
      : []
    const ids = [...userIds, ...found.map((u) => u.id)]
    if (ids.length) await db.delete(schema.users).where(drizzle.inArray(schema.users.id, ids))
    // email_hash のない平文の行（手で作ったもの）
    for (const e of emails) await db.execute(drizzle.sql`DELETE FROM users WHERE email_hash IS NULL AND email = ${e}`)
    await client.end()
  })

  let ipSeq = 0
  /** ほかの db テストのファイルと重ならない 10.22.* */
  function newIp() {
    ipSeq++
    return `10.22.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`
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
    async function sendOtp(email: string) {
      const ip = newIp()
      const headers = new Headers({ "x-real-ip": ip, "x-turnstile-token": "ok" })
      await auth.api.sendVerificationOTP({ body: { email, type: "sign-in" }, headers })
      return { ip, otp: [...mails].reverse().find((m) => m.to === email.trim().toLowerCase())!.otp }
    }
    async function login(email: string) {
      const { ip, otp } = await sendOtp(email)
      const res = await auth.api.signInEmailOTP({ body: { email, otp }, headers: new Headers({ "x-real-ip": ip }) })
      return res.user as { id: string }
    }
    return { auth, login, sendOtp }
  }

  /** 列の型を通さずに、平文の email の行を入れる（email_hash は別のアドレスの HMAC。NOT NULL なので必ず入れる） */
  async function insertPlain(email: string, hashOf: string) {
    const id = crypto.randomUUID()
    userIds.push(id)
    await db.execute(
      drizzle.sql`INSERT INTO users (id, email, email_hash, name, email_verified_flag) VALUES (${id}, ${email}, ${emailLookupHash(hashOf)}, '', true)`
    )
    return id
  }
  async function insertHashed(email: string) {
    const id = crypto.randomUUID()
    userIds.push(id)
    await db.insert(schema.users).values(withEmailHash({ id, email, emailHash: emailLookupHash(email), name: "" }))
    return id
  }
  async function hashedCount(email: string) {
    const rows = await db.select({ id: schema.users.id }).from(schema.users).where(drizzle.eq(schema.users.emailHash, emailLookupHash(email)!))
    return rows.length
  }

  it("平文の email の行には、そのアドレスで引いても一致しない（段階 4 で平文との OR を外した）", async () => {
    const email = newEmail()
    const plain = await insertPlain(email, newEmail())
    expect(await findUserIdByEmail(db, email)).toBeNull()
    expect(await findUserIdByEmail(db, email.toUpperCase())).toBeNull()
    // ログインすると、平文の行ではなく新しいユーザー（email_hash を持つ行）になる
    const user = await setup().login(email)
    userIds.push(user.id)
    expect(user.id).not.toBe(plain)
    expect(await hashedCount(email)).toBe(1)
  })

  it("email_hash のない行は作れない（NOT NULL）", async () => {
    const id = crypto.randomUUID()
    userIds.push(id)
    await expect(
      db.execute(drizzle.sql`INSERT INTO users (id, email, name) VALUES (${id}, ${newEmail()}, '')`)
    ).rejects.toMatchObject({ cause: { code: "23502" } })
    await expect(
      db.execute(drizzle.sql`INSERT INTO users (id, email, email_hash, name) VALUES (${id}, ${newEmail()}, NULL, '')`)
    ).rejects.toMatchObject({ cause: { code: "23502" } })
  })

  it("users.email に一意の制約はなく、一意性は email_hash の一意のインデックスだけで守る", async () => {
    const rows = await db.execute<{ conname: string }>(
      drizzle.sql`SELECT conname FROM pg_constraint WHERE conrelid = 'users'::regclass AND contype = 'u'`
    )
    expect(Array.from(rows).map((r) => r.conname)).not.toContain("users_email_unique")
    // 同じ平文の email の行が 2 つあっても（email_hash が違えば）入る
    const email = newEmail()
    await insertPlain(email, newEmail())
    await insertPlain(email, newEmail())
  })

  it("正規化できないアドレスは、何もない・暗号文の行にも一致せず null", async () => {
    for (const bad of ["", "   ", "no-at-sign", "a@b", "ｔａｒｏ@例え.jp", "x@exa\nmple.com", "a b@example.com"]) {
      expect(await findUserIdByEmail(db, bad)).toBeNull()
    }
  })

  it("LIKE の記号や SQL の断片を含むアドレスでも、他のユーザーに一致しない", async () => {
    const email = newEmail()
    await insertHashed(email)
    for (const evil of ["%@example.com", "_@example.com", `' OR 1=1 --@example.com`, `${email}' OR '1'='1`]) {
      expect(await findUserIdByEmail(db, evil)).toBeNull()
    }
  })

  it("同じ OTP で同時に新規ログインしても、同じアドレスのユーザーは 1 人だけ", async () => {
    const email = newEmail()
    const t = setup()
    const { ip, otp } = await t.sendOtp(email)
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        t.auth.api.signInEmailOTP({ body: { email, otp }, headers: new Headers({ "x-real-ip": ip }) })
      )
    )
    expect(await hashedCount(email)).toBe(1)
    const ids = new Set(results.flatMap((r) => (r.status === "fulfilled" ? [(r.value.user as { id: string }).id] : [])))
    expect(ids.size).toBeLessThanOrEqual(1)
  })

  it("内側のユーザー作成を同時に 2 回呼んでも、2 人目は一意のインデックスで止まる", async () => {
    const email = newEmail()
    const ctx = await setup().auth.$context
    const results = await Promise.allSettled([
      ctx.internalAdapter.createUser({ email, name: "a", emailVerified: true }, { method: "email-otp" }),
      ctx.internalAdapter.createUser({ email: email.toUpperCase(), name: "b", emailVerified: true }, { method: "email-otp" }),
    ])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    expect(await hashedCount(email)).toBe(1)
  })

  it("呼び出し側が渡した emailHash は上書きされ、別のアドレスの HMAC を差し込めない", async () => {
    const email = newEmail()
    const victim = newEmail()
    const ctx = await setup().auth.$context
    const created = await ctx.adapter.create<{ id: string }>({
      model: "user",
      data: { email, name: "", emailVerified: false, createdAt: new Date(), updatedAt: new Date(), emailHash: emailLookupHash(victim) },
    })
    userIds.push(created.id)
    const [row] = await db.execute<{ email_hash: string }>(drizzle.sql`SELECT email_hash FROM users WHERE id = ${created.id}`)
    expect(row.email_hash).toBe(emailLookupHash(email))
    expect(await findUserIdByEmail(db, victim)).toBeNull()
  })

  it("email を別のユーザーのアドレスに更新すると失敗し、どちらの行も変わらない", async () => {
    const a = newEmail()
    const b = newEmail()
    const idA = await insertHashed(a)
    const idB = await insertHashed(b)
    const ctx = await setup().auth.$context
    await expect(ctx.adapter.update({ model: "user", where: [{ field: "id", value: idA }], update: { email: b } })).rejects.toThrow()
    expect(await findUserIdByEmail(db, a)).toBe(idA)
    expect(await findUserIdByEmail(db, b)).toBe(idB)
  })

  it("email を更新すると email_hash も変わり、古いアドレスでは引けなくなる", async () => {
    const a = newEmail()
    const b = newEmail()
    const id = await insertHashed(a)
    const ctx = await setup().auth.$context
    await ctx.adapter.update({ model: "user", where: [{ field: "email", value: a.toUpperCase() }], update: { email: b } })
    expect(await findUserIdByEmail(db, a)).toBeNull()
    expect(await findUserIdByEmail(db, b)).toBe(id)
  })

  it("見つからない・正規化できないアドレスでの更新・削除は、ほかのユーザーに触れない", async () => {
    const email = newEmail()
    const id = await insertHashed(email)
    const ctx = await setup().auth.$context
    for (const bad of ["%", "", "nobody-" + crypto.randomUUID() + "@example.com"]) {
      expect(await ctx.adapter.update({ model: "user", where: [{ field: "email", value: bad }], update: { name: "hacked" } })).toBeNull()
      expect(await ctx.adapter.deleteMany({ model: "user", where: [{ field: "email", value: bad }] })).toBe(0)
      expect(await ctx.adapter.count({ model: "user", where: [{ field: "email", value: bad }] })).toBe(0)
    }
    const [row] = await db.select({ name: schema.users.name }).from(schema.users).where(drizzle.eq(schema.users.id, id))
    expect(row.name).toBe("")
  })

  it("トランザクションの中で作ったユーザーを、同じトランザクションの中で email で引ける", async () => {
    const email = newEmail()
    const ctx = await setup().auth.$context
    const found = await ctx.adapter.transaction(async (trx) => {
      const created = await trx.create<{ id: string }>({
        model: "user",
        data: { email, name: "", emailVerified: false, createdAt: new Date(), updatedAt: new Date() },
      })
      userIds.push(created.id)
      return trx.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: email }] })
    })
    expect(found).not.toBeNull()
  })
})
