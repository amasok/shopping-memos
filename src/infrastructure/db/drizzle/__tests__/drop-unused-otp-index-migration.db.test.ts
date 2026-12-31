// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * otp_events の使わない索引を消す migration 0028（#353）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

it("索引を 1 つ消すだけのマイグレーションで、待ち続けない", () => {
  const file = path.resolve(__dirname, "../migrations/0028_353_drop_unused_otp_index_contract.sql")
  const statements = readFileSync(file, "utf8")
    .replace(/^--(?!>).*$/gm, "")
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
  expect(statements).toEqual([
    "SET LOCAL lock_timeout = '5s';",
    'DROP INDEX "otp_events_email_ip_kind_created_idx";',
  ])
})

describe.skipIf(!TEST_DB_URL)("otp_events の索引（実 DB）", () => {
  let sql: postgres.Sql

  beforeAll(() => {
    sql = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} })
  })
  afterAll(() => sql?.end())

  it("使わない索引だけが消え、ほかの索引は残っている", async () => {
    const rows = await sql<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'otp_events' ORDER BY indexname`
    expect(rows.map((row) => row.indexname)).toEqual([
      "otp_events_email_ip_hash_kind_created_idx",
      "otp_events_email_kind_created_idx",
      "otp_events_kind_created_idx",
      "otp_events_pkey",
    ])
  })
})
