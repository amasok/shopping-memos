// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"

/** お知らせに、人ごとの内訳の列を足すマイグレーション（#428 の 3.2） */
const sql = readFileSync(path.resolve(__dirname, "../migrations/0024_428_notification_details_expand.sql"), "utf8")

it("NULL を許す列を 1 つ足すだけで、前の版の書き込みが失敗する制約は付けない", () => {
  const statements = sql.replace(/^--(?!>).*$/gm, "").split("--> statement-breakpoint").map((s) => s.trim())
  expect(statements).toEqual([
    "SET LOCAL lock_timeout = '5s';",
    'ALTER TABLE "notifications" ADD COLUMN "details" jsonb;',
  ])
})
