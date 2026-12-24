// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"

/** お知らせの表を足すマイグレーション（#376 の 1.1）。表そのものは、runWithNotices.db.test.ts などが当てた後の DB で確かめる */
const sql = readFileSync(path.resolve(__dirname, "../migrations/0018_376_notifications_expand.sql"), "utf8")

it("足すだけのマイグレーションで、今ある表には外部キーの参照のほか触らない", () => {
  const statements = sql.replace(/^--(?!>).*$/gm, "").split("--> statement-breakpoint").map((s) => s.trim())
  expect(statements).toHaveLength(6)
  expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s';")
  for (const statement of statements.slice(1)) {
    expect(statement).toMatch(/^(CREATE TABLE "notifications"|ALTER TABLE "notifications" ADD CONSTRAINT|CREATE (UNIQUE )?INDEX "\w+" ON "notifications")/)
  }
  expect(sql).not.toMatch(/\b(DROP|DELETE FROM|TRUNCATE|RENAME|ALTER COLUMN|INSERT)\b/i)
})
