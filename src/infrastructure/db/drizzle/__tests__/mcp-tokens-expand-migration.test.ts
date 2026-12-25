// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"

/** 外部のエージェントのトークンの表を足すマイグレーション（#304 の 1.3）。表そのものは、*.db.test.ts が当てた後の DB で確かめる */
const DIR = path.resolve(import.meta.dirname, "../migrations")
// ほかのブランチの後ろに作り直すと番号が変わるので、名前で探す
const files = readdirSync(DIR).filter((file) => file.endsWith("_304_mcp_tokens_expand.sql"))

it("足すだけのマイグレーションで、今ある表には外部キーの参照のほか触らない", () => {
  expect(files).toHaveLength(1)
  const sql = readFileSync(path.join(DIR, files[0]), "utf8")
  const statements = sql.replace(/^--(?!>).*$/gm, "").split("--> statement-breakpoint").map((s) => s.trim())
  expect(statements).toHaveLength(5)
  expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s';")
  for (const statement of statements.slice(1)) {
    expect(statement).toMatch(/^(CREATE TABLE "mcp_tokens"|ALTER TABLE "mcp_tokens" ADD CONSTRAINT|CREATE INDEX "\w+" ON "mcp_tokens")/)
  }
  expect(sql).not.toMatch(/\b(DROP|DELETE FROM|TRUNCATE|RENAME|ALTER COLUMN|INSERT)\b/i)
})
