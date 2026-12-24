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

  // EXPLAIN は表の統計しだいで主キー (item_id, tag_id) と同点になり、選ばれる索引が変わる。索引の定義を見る
  it("タグの ID だけで行を探せる索引が、使える状態である", async () => {
    const [index] = await sql`
      SELECT pg_get_indexdef(indexrelid) AS definition, indisvalid AS valid, indisready AS ready
      FROM pg_index WHERE indexrelid = to_regclass('public.item_tags_tag_id_idx')`
    expect(index).toEqual({
      definition: "CREATE INDEX item_tags_tag_id_idx ON public.item_tags USING btree (tag_id)",
      valid: true,
      ready: true,
    })
  })
})
