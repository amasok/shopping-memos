// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"

const sql = readFileSync(path.resolve(__dirname, "../migrations/0012_306_login_history.sql"), "utf8")

/** ログイン履歴と閲覧の記録の表を足すマイグレーション（#306 の段階 2）。リリース A で先に当てるので、足すだけ */
it("新しい 2 つの表とその制約・インデックスを足すだけで、前からある表には触らない", () => {
  const statements = sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)
  for (const statement of statements) {
    expect(statement).toMatch(/^(CREATE TABLE|ALTER TABLE|CREATE INDEX "\w+" ON) "(login_events|auth_record_views)"/)
  }
  expect(sql).not.toMatch(/\b(DROP|DELETE FROM|TRUNCATE|RENAME|ALTER COLUMN|UPDATE "|INSERT)\b/i)
})

it("利用者を消すと、どちらの表の行も一緒に消える", () => {
  expect(sql.match(/REFERENCES "public"\."users"\("id"\) ON DELETE cascade/g)).toHaveLength(2)
})
