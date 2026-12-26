// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"

/** 期限で消す前の知らせの記録の表を足すマイグレーション（#299 の段階 6）。表そのものは dormant-purge.db.test.ts で確かめる */
const DIR = path.resolve(import.meta.dirname, "../migrations")
// ほかのブランチの後ろに作り直すと番号が変わるので、名前で探す
const files = readdirSync(DIR).filter((file) => file.endsWith("_299_dormant_purge_notices_expand.sql"))

it("足すだけのマイグレーションで、今ある表には外部キーの参照のほか触らない", () => {
  expect(files).toHaveLength(1)
  const sql = readFileSync(path.join(DIR, files[0]), "utf8")
  const statements = sql.replace(/^--(?!>).*$/gm, "").split("--> statement-breakpoint").map((s) => s.trim())
  expect(statements).toHaveLength(3)
  expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s';")
  expect(statements[1]).toMatch(/^CREATE TABLE "dormant_purge_notices"/)
  // 退会で一緒に消える
  expect(statements[2]).toMatch(/^ALTER TABLE "dormant_purge_notices" ADD CONSTRAINT .* ON DELETE cascade/)
  // 宛先を残す列を持たない
  expect(statements[1].match(/^\t"\w+"/gm)).toEqual(['\t"user_id"', '\t"kind"', '\t"sent_at"'])
  expect(sql).not.toMatch(/\b(DROP|DELETE FROM|TRUNCATE|RENAME|ALTER COLUMN|INSERT)\b/i)
})
