// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

/**
 * #306 段階 1: 切り替えの前の平文の行と新しい行が混ざる境目で、上限とロックがゆるまないこと（実 DB）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const HMAC_KEY = "test-otp-event-hmac-key-0123456789abcdef"
const MIN = 60 * 1000
const ago = (ms: number) => new Date(Date.now() - ms)

describe.skipIf(!TEST_DB_URL)("OtpEventRepository の移行の境目（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase<typeof import("@/infrastructure/db/drizzle/schema")>
  let Repo: typeof import("../infrastructure/OtpEventRepository").OtpEventRepository
  const hashes: string[] = []

  beforeAll(async () => {
    const postgres = (await import("postgres")).default
    const schema = await import("@/infrastructure/db/drizzle/schema")
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    Repo = (await import("../infrastructure/OtpEventRepository")).OtpEventRepository
  })

  afterAll(async () => {
    if (!client) return
    if (hashes.length) await client`DELETE FROM otp_events WHERE email_hash IN ${client(hashes)}`
    await client.end()
  })

  function setup() {
    const repo = new Repo(db, HMAC_KEY)
    const email = `${crypto.randomUUID()}@example.com`
    const hash = repo.hashEmail(email)
    hashes.push(hash)
    /** 切り替えの前のコードが書いた行（ip は平文、ip_hash は NULL） */
    const legacy = (kind: string, ip: string, at: Date) =>
      client`INSERT INTO otp_events (id, email_hash, ip, kind, created_at)
        VALUES (${crypto.randomUUID()}, ${hash}, ${ip}, ${kind}, ${at.toISOString().replace("Z", "")})`
    return { repo, email, hash, legacy }
  }

  it("平文の attempted 5 件と新しい attempted 4 件があるとき、次の照合が 10 回目としてロックする", async () => {
    const ip = "203.0.113.101"
    const { repo, email, legacy } = setup()
    for (let i = 0; i < 5; i++) await legacy("attempted", ip, ago((60 - i) * MIN))
    // 1 つのコードは 3 回までなので、新しい 4 件は 2 つのコードに分けて記録する
    for (const at of [40, 20]) {
      await repo.guardSend(email, ip, ago(at * MIN))
      for (let i = 1; i <= 2; i++) await repo.guardVerify(email, ip, ago((at - i) * MIN))
    }
    await repo.guardSend(email, ip)
    expect(await repo.guardVerify(email, ip)).toEqual({ kind: "verify", locksAfter: true })
    expect(await repo.guardVerify(email, ip)).toEqual({ kind: "reject", reason: "locked" })
  })

  it("切り替えの前に送ったコードで 2 回まちがえていれば、切り替えの後は 1 回しか照合できない", async () => {
    const ip = "203.0.113.102"
    const { repo, email, legacy } = setup()
    await legacy("sent", ip, ago(3 * MIN))
    await legacy("attempted", ip, ago(2 * MIN))
    await legacy("attempted", ip, ago(1 * MIN))
    expect(await repo.guardVerify(email, ip)).toEqual({ kind: "verify", locksAfter: false })
    expect(await repo.guardVerify(email, ip)).toEqual({ kind: "reject", reason: "code-attempts-exceeded" })
  })

  it("平文の unlocked より前の平文の失敗は、切り替えの後もロックに数えない", async () => {
    const ip = "203.0.113.103"
    const { repo, email, legacy } = setup()
    for (let i = 0; i < 9; i++) await legacy("attempted", ip, ago((60 - i) * MIN))
    await legacy("unlocked", ip, ago(30 * MIN))
    await repo.guardSend(email, ip)
    expect(await repo.guardVerify(email, ip)).toEqual({ kind: "verify", locksAfter: false })
  })

  it("平文の行がある IP に同時に照合を送っても、10 回でロックする", async () => {
    const ip = "203.0.113.104"
    const { repo, email, legacy } = setup()
    for (let i = 0; i < 8; i++) await legacy("attempted", ip, ago((60 - i) * MIN))
    await repo.guardSend(email, ip)
    const results = await Promise.all(Array.from({ length: 10 }, () => repo.guardVerify(email, ip)))
    expect(results.filter((r) => r.kind === "verify")).toHaveLength(2)
    expect(results.filter((r) => r.kind === "reject" && r.reason === "locked")).toHaveLength(8)
  })

  it("平文の登録がある IP で、別々のアドレスが同時に登録しても、IP ごとの上限を超えない", async () => {
    const ip = "203.0.113.105"
    const old = setup()
    for (let i = 0; i < 8; i++) await old.legacy("passkey_registered", ip, ago((60 - i) * MIN))
    const users = Array.from({ length: 6 }, setup)
    const results = await Promise.all(users.map((u) => u.repo.guardPasskeyRegistration(u.email, ip)))
    expect(results.filter((r) => r.kind === "allow")).toHaveLength(2)
  })

  it("IP が取れないときの平文の unknown の行も、unknown の上限に数える", async () => {
    const { repo, email, legacy } = setup()
    for (let i = 0; i < 5; i++) await legacy("sent", "unknown", ago((50 - i * 10) * MIN))
    expect(await repo.guardSend(email, "unknown")).toEqual({ kind: "silent", reason: "address-ip-limit" })
  })

  it("書き戻しで ip が暗号文になった行（ip_hash は NULL）は、最新の sent と 1 つのコードの 3 回に数え、ログを出さない", async () => {
    const { encodeEncryptedValue } = await import("@/infrastructure/db/drizzle/encryptedText")
    const ip = "203.0.113.106"
    const { repo, email, legacy } = setup()
    const enc = () => encodeEncryptedValue(ip, { table: "otp_events", column: "ip" })
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await legacy("sent", enc(), ago(30 * 1000))
      expect(await repo.guardSend(email, ip)).toEqual({ kind: "silent", reason: "resend-interval" })
      for (let i = 0; i < 3; i++) await legacy("attempted", enc(), ago((20 - i) * 1000))
      expect(await repo.guardVerify(email, ip)).toEqual({ kind: "reject", reason: "code-attempts-exceeded" })
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })
})
