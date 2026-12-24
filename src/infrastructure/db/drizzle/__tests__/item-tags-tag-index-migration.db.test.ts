// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * タグから商品のタグを引く索引を足すマイグレーション（#360）。索引がないと、タグを 1 つ消すたびに cascade が
 * item_tags 全体を読み、データの多い人の退会が時間切れになる。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

it("索引を足すだけのマイグレーションで、待ち続けない", () => {
  const file = path.resolve(__dirname, "../migrations/0017_360_item_tags_tag_index.sql")
  const statements = readFileSync(file, "utf8")
    .replace(/^--(?!>).*$/gm, "")
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
  expect(statements).toEqual([
    "SET LOCAL lock_timeout = '5s';",
    'CREATE INDEX "item_tags_tag_id_idx" ON "item_tags" USING btree ("tag_id");',
  ])
})

describe.skipIf(!TEST_DB_URL)("item_tags の索引（実 DB）", () => {
  let sql: postgres.Sql

  beforeAll(() => {
    sql = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} })
  })
  afterAll(() => sql?.end())

  it("タグの ID だけで、索引を使って行を探せる", async () => {
    const plan = await sql.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`
      // 主キー (item_id, tag_id) を端から読む形も選ばせない
      await tx`SET LOCAL enable_indexonlyscan = off`
      return tx`EXPLAIN SELECT 1 FROM item_tags WHERE tag_id = 'x'`
    })
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain("item_tags_tag_id_idx")
  })
})
