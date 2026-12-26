// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"

/** グループを外部のエージェントに使わせる設定の列を足すマイグレーション（#428 の 1.1） */
const sql = readFileSync(path.resolve(__dirname, "../migrations/0023_428_group_agents_expand.sql"), "utf8")

it("列を 4 つ足すだけで、前の版の書き込みが失敗する制約は付けない", () => {
  const statements = sql.replace(/^--(?!>).*$/gm, "").split("--> statement-breakpoint").map((s) => s.trim())
  expect(statements).toEqual([
    "SET LOCAL lock_timeout = '5s';",
    'ALTER TABLE "group_join_requests" ADD COLUMN "agents_acknowledged" boolean DEFAULT false NOT NULL;',
    'ALTER TABLE "group_members" ADD COLUMN "agents_allowed_at" timestamp;',
    'ALTER TABLE "groups" ADD COLUMN "agents_requested_at" timestamp;',
    'ALTER TABLE "groups" ADD COLUMN "agents_delete_allowed_at" timestamp;',
  ])
})
