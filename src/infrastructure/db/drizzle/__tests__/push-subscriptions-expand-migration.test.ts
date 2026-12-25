// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"

/** プッシュの送り先の表を足すマイグレーション（#376 の 3.1）。表そのものは、push.db.test.ts が当てた後の DB で確かめる */
const sql = readFileSync(path.resolve(__dirname, "../migrations/0019_376_push_subscriptions_expand.sql"), "utf8")

it("足すだけのマイグレーションで、今ある表には外部キーの参照のほか触らない", () => {
  const statements = sql.replace(/^--(?!>).*$/gm, "").split("--> statement-breakpoint").map((s) => s.trim())
  expect(statements).toHaveLength(5)
  expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s';")
  for (const statement of statements.slice(1)) {
    expect(statement).toMatch(
      /^(CREATE TABLE "push_subscriptions"|ALTER TABLE "push_subscriptions" ADD CONSTRAINT|CREATE (UNIQUE )?INDEX "\w+" ON "push_subscriptions")/
    )
  }
  expect(sql).not.toMatch(/\b(DROP|DELETE FROM|TRUNCATE|RENAME|ALTER COLUMN|INSERT)\b/i)
})
