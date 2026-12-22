// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { withEmailHash } from "@/test/userRows"

/**
 * OtpEventRepository（#61 A3a 1.3）を実 DB で確かめるテスト
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 * 同時の照合を確かめるため、接続を 10 本にした専用の drizzle を使う（アプリの既定は開発では 1 本）
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const HMAC_KEY = "test-otp-event-hmac-key-0123456789abcdef"
const IP = "203.0.113.1"
const OTHER_IP = "198.51.100.7"
const MIN = 60 * 1000
const DAY = 24 * 60 * MIN

describe.skipIf(!TEST_DB_URL)("OtpEventRepository（実 DB）", () => {
  type Ctx = {
    client: import("postgres").Sql
    db: import("drizzle-orm/postgres-js").PostgresJsDatabase<typeof import("@/infrastructure/db/drizzle/schema")>
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    Repo: typeof import("../infrastructure/OtpEventRepository").OtpEventRepository
  }
  let ctx: Ctx
  const hashes: string[] = []

  beforeAll(async () => {
    const postgres = (await import("postgres")).default
    const { drizzle } = await import("drizzle-orm/postgres-js")
    const schema = await import("@/infrastructure/db/drizzle/schema")
    const client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    ctx = {
      client,
      db: drizzle(client, { schema }),
      schema,
      drizzle: await import("drizzle-orm"),
      Repo: (await import("../infrastructure/OtpEventRepository")).OtpEventRepository,
    }
  })

  afterAll(async () => {
    if (!ctx) return
    if (hashes.length) {
      await ctx.db.delete(ctx.schema.otpEvents).where(ctx.drizzle.inArray(ctx.schema.otpEvents.emailHash, hashes))
    }
    await ctx.client.end()
  })

  /** テストごとに別のアドレス（ほかのテストの記録と混ざらないように） */
  function setup() {
    const repo = new ctx.Repo(ctx.db, HMAC_KEY)
    const email = `${crypto.randomUUID()}@example.com`
    hashes.push(repo.hashEmail(email))
    return { repo, email }
  }

  async function rows(repo: InstanceType<Ctx["Repo"]>, email: string) {
    return ctx.db
      .select()
      .from(ctx.schema.otpEvents)
      .where(ctx.drizzle.eq(ctx.schema.otpEvents.emailHash, repo.hashEmail(email)))
  }

  it("記録にはアドレスの平文が残らない", async () => {
    const { repo, email } = setup()
    expect(await repo.guardSend(email, IP)).toEqual({ kind: "send" })

    const [row] = await rows(repo, email)
    expect(row.kind).toBe("sent")
    expect(row.ip).toBe(IP)
    expect(row.emailHash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(row)).not.toContain(email)
    expect(JSON.stringify(row)).not.toContain(email.split("@")[0])
  })

  describe("IP の暗号化と HMAC（#306）", () => {
    type Kind = "sent" | "attempted" | "locked" | "unlocked" | "passkey_registered"

    async function rawRows(emailHash: string) {
      return ctx.client<{ ip: string; ip_hash: string | null; kind: string }[]>`
        SELECT ip, ip_hash, kind FROM otp_events WHERE email_hash = ${emailHash} ORDER BY created_at, kind`
    }

    /** 切り替えの前のコードが書いた行（ip は平文、ip_hash は NULL）。ip に暗号文を渡せば、書き戻しの後の行になる */
    async function legacy(emailHash: string, kind: Kind, ip: string, at: Date) {
      await ctx.client`INSERT INTO otp_events (id, email_hash, ip, kind, created_at)
        VALUES (${crypto.randomUUID()}, ${emailHash}, ${ip}, ${kind}, ${at.toISOString().replace("Z", "")})`
    }

    const ago = (ms: number) => new Date(Date.now() - ms)

    it("コードの送信と照合の記録の IP は暗号文で保存され、ip_hash は HMAC になる", async () => {
      const { repo, email } = setup()
      await repo.guardSend(email, IP)
      await repo.guardVerify(email, IP)
      await repo.recordUnlocked(email, IP)
      const raw = await rawRows(repo.hashEmail(email))
      expect(raw.map((r) => r.kind).sort()).toEqual(["attempted", "sent", "unlocked"])
      for (const r of raw) {
        expect(r.ip).toMatch(/^s1\.1\./)
        expect(r.ip_hash).toBe(repo.hashIp(IP))
        expect(JSON.stringify(r)).not.toContain(IP)
      }
      expect((await rows(repo, email)).map((r) => r.ip)).toEqual([IP, IP, IP])
      expect(repo.hashIp(IP)).not.toBe(repo.hashIp(OTHER_IP))
    })

    it("IP に結びつかない記録（passkey_notified）も、unknown の暗号文と HMAC を入れる", async () => {
      const { repo, email } = setup()
      await repo.recordPasskeyNotified(email)
      const [raw] = await rawRows(repo.hashEmail(email))
      expect(raw.ip).toMatch(/^s1\.1\./)
      expect(raw.ip_hash).toBe(repo.hashIp("unknown"))
    })

    it("切り替えの前の平文の locked だけがあるときもロックされる", async () => {
      const { repo, email } = setup()
      await legacy(repo.hashEmail(email), "locked", IP, ago(60 * MIN))
      expect(await repo.guardVerify(email, IP)).toEqual({ kind: "reject", reason: "locked" })
      expect(await repo.guardSend(email, IP)).toEqual({ kind: "silent", reason: "locked" })
      // ロックは IP ごと
      expect(await repo.guardSend(email, OTHER_IP)).toEqual({ kind: "send" })
    })

    it("切り替えの前の平文の attempted が 9 件あるとき、次の照合でロックされる", async () => {
      const { repo, email } = setup()
      for (let i = 0; i < 9; i++) await legacy(repo.hashEmail(email), "attempted", IP, ago((60 - i) * MIN))
      await repo.guardSend(email, IP)
      expect(await repo.guardVerify(email, IP)).toEqual({ kind: "verify", locksAfter: true })
      expect(await repo.guardVerify(email, IP)).toEqual({ kind: "reject", reason: "locked" })
    })

    it("切り替えの前の平文の sent も「アドレス × IP」の上限に数える（最新の sent が平文の行のときも）", async () => {
      const { repo, email } = setup()
      for (let i = 0; i < 5; i++) await legacy(repo.hashEmail(email), "sent", IP, ago((50 - i * 10) * MIN))
      expect(await repo.guardSend(email, IP)).toEqual({ kind: "silent", reason: "address-ip-limit" })
      expect(await repo.guardSend(email, OTHER_IP)).toEqual({ kind: "send" })
    })

    it("切り替えの前の平文の行は、IP ごとの 1 日の送信の数にも、新しい行と合わせて数える", async () => {
      const ip = "203.0.113.77"
      const a = setup()
      const b = setup()
      await legacy(a.repo.hashEmail(a.email), "sent", ip, ago(60 * MIN))
      await legacy(a.repo.hashEmail(a.email), "sent", ip, ago(25 * 60 * MIN))
      await legacy(a.repo.hashEmail(a.email), "attempted", ip, ago(60 * MIN))
      await b.repo.guardSend(b.email, ip)
      expect(await a.repo.sentFromIpLast24h(ip)).toBe(2)
      expect(await a.repo.sentFromIpLast24h("203.0.113.78")).toBe(0)
    })

    it("切り替えの前の平文のパスキーの登録も、IP ごとの上限に数える", async () => {
      const ip = "203.0.113.79"
      const other = setup()
      const { repo, email } = setup()
      for (let i = 0; i < 9; i++) await legacy(repo.hashEmail(other.email), "passkey_registered", ip, ago((60 - i) * MIN))
      expect(await repo.guardPasskeyRegistration(email, ip)).toEqual({ kind: "allow" })
      expect((await repo.guardPasskeyRegistration(email, ip)).kind).not.toBe("allow")
      expect((await repo.checkPasskeyRegistration(email, ip)).kind).not.toBe("allow")
    })

    it("ip を復号できない行があっても、コードの送信と照合が動く", async () => {
      const { repo, email } = setup()
      const hash = repo.hashEmail(email)
      const broken = `s1.9.${"A".repeat(60)}`
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        // ip_hash のある行と、ない行（最新の sent・unlocked にも当たる）の両方
        await ctx.client`INSERT INTO otp_events (id, email_hash, ip, ip_hash, kind, created_at)
          VALUES (${crypto.randomUUID()}, ${hash}, ${broken}, ${repo.hashIp(IP)}, 'attempted', ${ago(30 * MIN).toISOString().replace("Z", "")})`
        await legacy(hash, "unlocked", broken, ago(40 * MIN))
        await legacy(hash, "sent", broken, ago(20 * MIN))
        await legacy(hash, "attempted", broken, ago(19 * MIN))
        expect(await repo.guardVerify(email, IP)).toEqual({ kind: "verify", locksAfter: false })
        expect(await repo.guardSend(email, IP)).toEqual({ kind: "send" })
        expect(log.mock.calls.flat().join(" ")).not.toContain(broken)
      } finally {
        log.mockRestore()
      }
    })

    it("IP を復号できない行も、1 つのコードの 3 回には数える", async () => {
      const { repo, email } = setup()
      await repo.guardSend(email, IP, ago(5 * MIN))
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        for (let i = 0; i < 3; i++) await legacy(repo.hashEmail(email), "attempted", `s1.9.${"A".repeat(60)}`, ago((4 - i) * MIN))
        expect(await repo.guardVerify(email, IP)).toEqual({ kind: "reject", reason: "code-attempts-exceeded" })
      } finally {
        log.mockRestore()
      }
    })
  })

  it("同じアドレスは同じ HMAC になり、鍵が違えば別の値になる", () => {
    const a = new ctx.Repo(ctx.db, HMAC_KEY)
    const b = new ctx.Repo(ctx.db, `${HMAC_KEY}-other`)
    expect(a.hashEmail("taro@example.com")).toBe(a.hashEmail("taro@example.com"))
    expect(a.hashEmail("taro@example.com")).not.toBe(b.hashEmail("taro@example.com"))
  })

  it("正規化していないアドレスは受け付けない（大文字・空白の違いで別のキーにしない）", () => {
    const repo = new ctx.Repo(ctx.db, HMAC_KEY)
    expect(() => repo.hashEmail("Taro@Example.com")).toThrow()
    expect(() => repo.hashEmail(" taro@example.com")).toThrow()
  })

  it("黙って見送った送信は記録しない", async () => {
    const { repo, email } = setup()
    const now = new Date()
    await repo.guardSend(email, IP, now)
    expect(await repo.guardSend(email, OTHER_IP, new Date(now.getTime() + 10_000))).toEqual({
      kind: "silent",
      reason: "resend-interval",
    })
    expect((await rows(repo, email)).map((r) => r.kind)).toEqual(["sent"])
  })

  it("同時に照合を送っても 3 回までしか照合されない", async () => {
    const { repo, email } = setup()
    await repo.guardSend(email, IP)
    const results = await Promise.all(Array.from({ length: 10 }, () => repo.guardVerify(email, IP)))

    expect(results.filter((r) => r.kind === "verify")).toHaveLength(3)
    expect(results.filter((r) => r.kind === "reject" && r.reason === "code-attempts-exceeded")).toHaveLength(7)
    expect((await rows(repo, email)).filter((r) => r.kind === "attempted")).toHaveLength(3)
  })

  it("同時に照合を送っても 10 回でロックされる", async () => {
    const { repo, email } = setup()
    // 送り直しをはさんで 9 回失敗する（1 つのコードの 3 回には当たらない）
    const start = Date.now() - 60 * MIN
    for (let i = 0; i < 3; i++) {
      const t = start + i * 10 * MIN
      await repo.guardSend(email, IP, new Date(t))
      for (let j = 1; j <= 3; j++) await repo.guardVerify(email, IP, new Date(t + j * 1000))
    }
    await repo.guardSend(email, IP)

    const results = await Promise.all(Array.from({ length: 3 }, () => repo.guardVerify(email, IP)))
    expect(results.filter((r) => r.kind === "verify")).toEqual([{ kind: "verify", locksAfter: true }])
    expect(results.filter((r) => r.kind === "reject" && r.reason === "locked")).toHaveLength(2)

    const kinds = (await rows(repo, email)).map((r) => r.kind)
    expect(kinds.filter((k) => k === "attempted")).toHaveLength(10)
    expect(kinds.filter((k) => k === "locked")).toHaveLength(1)
  })

  it("ロック中でも別の IP からは送信・照合に進める", async () => {
    const { repo, email } = setup()
    const start = Date.now() - 60 * MIN
    for (let i = 0; i < 4; i++) {
      const t = start + i * 10 * MIN
      await repo.guardSend(email, IP, new Date(t))
      for (let j = 1; j <= 3 && i * 3 + j <= 10; j++) await repo.guardVerify(email, IP, new Date(t + j * 1000))
    }
    expect(await repo.guardVerify(email, IP)).toEqual({ kind: "reject", reason: "locked" })
    expect(await repo.guardSend(email, IP)).toEqual({ kind: "silent", reason: "locked" })

    expect(await repo.guardSend(email, OTHER_IP)).toEqual({ kind: "send" })
    expect(await repo.guardVerify(email, OTHER_IP)).toEqual({ kind: "verify", locksAfter: false })
  })

  it("unlocked より前の照合は累積ロックに数えない", async () => {
    const { repo, email } = setup()
    const start = Date.now() - 60 * MIN
    for (let i = 0; i < 3; i++) {
      const t = start + i * 10 * MIN
      await repo.guardSend(email, IP, new Date(t))
      for (let j = 1; j <= 3; j++) await repo.guardVerify(email, IP, new Date(t + j * 1000))
    }
    await repo.recordUnlocked(email, OTHER_IP, new Date(start + 35 * MIN))
    await repo.guardSend(email, IP)
    expect(await repo.guardVerify(email, IP)).toEqual({ kind: "verify", locksAfter: false })
  })

  it("30 日より古い記録は消える", async () => {
    const { repo, email } = setup()
    const { email: oldEmail } = setup()
    const now = new Date()
    const old = new Date(now.getTime() - 30 * DAY - MIN)
    const recent = new Date(now.getTime() - 23 * 60 * MIN)
    await ctx.db.insert(ctx.schema.otpEvents).values([
      { id: crypto.randomUUID(), emailHash: repo.hashEmail(oldEmail), ip: IP, kind: "sent", createdAt: old },
      { id: crypto.randomUUID(), emailHash: repo.hashEmail(oldEmail), ip: IP, kind: "sent", createdAt: recent },
    ])

    // 新しいインスタンスの最初の送信のついでに消す
    await repo.guardSend(email, IP, now)
    const left = (await rows(repo, oldEmail)).map((r) => r.createdAt.getTime())
    expect(left).toEqual([recent.getTime()])
  })

  it("同時に通知を判定しても、通知を送るのは 1 回だけ（#61 A3b）", async () => {
    const { repo, email } = setup()
    const id = crypto.randomUUID()
    await ctx.db.insert(ctx.schema.users).values(withEmailHash({ id, email, emailHash: emailLookupHash(email), name: "家族" }))
    const results = await Promise.all(Array.from({ length: 5 }, () => repo.notifyOnce(email)))
    expect(results.filter(Boolean)).toHaveLength(1)
    expect((await rows(repo, email)).filter((r) => r.kind === "notified")).toHaveLength(1)
    await ctx.db.delete(ctx.schema.users).where(ctx.drizzle.eq(ctx.schema.users.id, id))
  })

  it("OTP の制限の通知は暗号化されたメールのユーザーにも 1 回だけ届く（#297）", async () => {
    const { repo, email } = setup()
    const id = crypto.randomUUID()
    await ctx.db.insert(ctx.schema.users).values(withEmailHash({ id, email, emailHash: emailLookupHash(email), name: "家族" }))
    // users.email は暗号文で保存されている
    const [raw] = await ctx.db.execute<{ email: string }>(ctx.drizzle.sql`SELECT email FROM users WHERE id = ${id}`)
    expect(raw.email).toMatch(/^s1\.1\./)
    expect(await repo.notifyOnce(email)).toBe(true)
    expect(await repo.notifyOnce(email)).toBe(false)
    expect((await rows(repo, email)).filter((r) => r.kind === "notified")).toHaveLength(1)
    await ctx.db.delete(ctx.schema.users).where(ctx.drizzle.eq(ctx.schema.users.id, id))
  })

  it("平文の email だけが一致する行（email_hash が別の値）には通知しない（#297 段階 4）", async () => {
    const { repo, email } = setup()
    const id = crypto.randomUUID()
    // 列の型を通さずに平文で入れる。email_hash は NOT NULL なので別の値
    await ctx.db.execute(ctx.drizzle.sql`INSERT INTO users (id, email, email_hash, name) VALUES (${id}, ${email}, ${`other-${id}`}, '')`)
    expect(await repo.notifyOnce(email)).toBe(false)
    await ctx.db.delete(ctx.schema.users).where(ctx.drizzle.eq(ctx.schema.users.id, id))
  })

  it("登録されていないアドレスには通知しない（#297）", async () => {
    const { repo, email } = setup()
    expect(await repo.notifyOnce(email)).toBe(false)
  })

  it("同時に送信数を判定しても、管理者への知らせは 1 回だけ（#61 A3b）", async () => {
    const { repo } = setup()
    // 並列のほかのテストの送信を数えないよう、3 日先の時計で判定する（30 日の掃除にも当たらない）
    const now = new Date(Date.now() + 3 * DAY)
    const filler = Array.from({ length: 71 }, (_, i) => {
      const email = `${crypto.randomUUID()}@example.com`
      hashes.push(repo.hashEmail(email))
      return { id: crypto.randomUUID(), emailHash: repo.hashEmail(email), ip: IP, kind: "sent", createdAt: new Date(now.getTime() - (i + 1) * MIN) }
    })
    await ctx.db.insert(ctx.schema.otpEvents).values(filler)
    const results = await Promise.all(Array.from({ length: 5 }, () => repo.checkAlert(now)))
    expect(results.filter((r) => r.alert)).toHaveLength(1)
    expect(results[0].sentLast24h).toBe(71)
  })

  it("掃除は、送信のついでにプロセス（インスタンス）ごとに 1 日 1 回だけ呼ぶ", async () => {
    // 同じ DB をほかのテストのファイルも並列に使うので、DB の行ではなく呼び出しの回数で確かめる
    const { repo, email } = setup()
    const purge = vi.spyOn(repo, "purgeExpired")
    const now = new Date()
    await repo.guardSend(email, IP, now)
    expect(purge).toHaveBeenCalledTimes(1)
    await repo.guardSend(`${crypto.randomUUID()}@example.com`, IP, new Date(now.getTime() + 60 * MIN))
    expect(purge).toHaveBeenCalledTimes(1)
    await repo.guardSend(`${crypto.randomUUID()}@example.com`, IP, new Date(now.getTime() + DAY + MIN))
    expect(purge).toHaveBeenCalledTimes(2)
  })

  it("別の IP の行を 1000 件以上積まれても、この IP のロックは解けない（読み込みの上限で落とさない）", async () => {
    const { repo, email } = setup()
    const start = Date.now() - 60 * MIN
    for (let i = 0; i < 4; i++) {
      const t = start + i * 10 * MIN
      await repo.guardSend(email, IP, new Date(t))
      for (let j = 1; j <= 3 && i * 3 + j <= 10; j++) await repo.guardVerify(email, IP, new Date(t + j * 1000))
    }
    expect(await repo.guardVerify(email, IP)).toEqual({ kind: "reject", reason: "locked" })

    // 攻撃者が別の IP から、ロックの後の時刻の行を 1200 件積む
    const hash = repo.hashEmail(email)
    const base = Date.now() - 5 * MIN
    const rowsToAdd = Array.from({ length: 1200 }, (_, i) => ({
      id: crypto.randomUUID(),
      emailHash: hash,
      ip: `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`,
      kind: i % 4 === 0 ? "sent" : "attempted",
      createdAt: new Date(base + i * 100),
    }))
    for (let i = 0; i < rowsToAdd.length; i += 300) {
      await ctx.db.insert(ctx.schema.otpEvents).values(rowsToAdd.slice(i, i + 300))
    }

    expect(await repo.guardVerify(email, IP)).toEqual({ kind: "reject", reason: "locked" })
    expect(await repo.guardSend(email, IP, new Date(Date.now() + 2 * MIN))).toMatchObject({ kind: "silent" })
  })
})
