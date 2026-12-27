// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getTableName, type Table } from "drizzle-orm"

const after = vi.hoisted(() => vi.fn())
vi.mock("next/server", () => ({ after }))

import {
  purgeAuthRecords,
  purgeAuthRecordsDaily,
  purgeAuthRecordsInBackground,
} from "../infrastructure/authRecordPurge"

/** 認証の記録の掃除の動かし方（#306 の D6）。消える行は login-history.db.test.ts で確かめる */
const NOW = new Date("2026-12-22T03:00:00.000Z")
const HOUR = 60 * 60 * 1000
const TABLES = [
  "login_events",
  // アドレスを変えた記録（#462）
  "email_changes",
  "otp_events",
  "auth_record_views",
  "auth_sessions",
  "auth_verifications",
  // グループの招待と QR（#300）。対の申し込みは、消えた招待があるときだけ消す
  "group_email_invites",
  "group_qr_invites",
  // お知らせ（#376）
  "notifications",
  // 外部のエージェントのトークン（#304）。包みを NULL にする更新の後に、古い行を消す
  "mcp_tokens (update)",
  "mcp_tokens",
]

/** delete・update した表の名前を記録する偽の DB。failing の表では DB のエラーになる。期限を過ぎた退会（#360）は due 人 */
function fakeDb(failing: string[] = [], due = 0) {
  const deleted: string[] = []
  const users = Array.from({ length: due }, (_, i) => ({ userId: `departing-${i}` }))
  const statement = (name: string) => ({
    where() {
      deleted.push(name)
      const error = Object.assign(new Error("Failed query: params: 203.0.113.5"), { params: ["203.0.113.5"] })
      const result = failing.includes(name) ? Promise.reject(error) : Promise.resolve([])
      return Object.assign(result, { returning: () => result })
    },
  })
  const db = {
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => users }) }) }) }),
    transaction: (work: (tx: unknown) => Promise<unknown>) => work(db),
    delete: (table: Table) => statement(getTableName(table)),
    update: (table: Table) => ({ set: () => statement(`${getTableName(table)} (update)`) }),
  }
  return { db: db as never, deleted }
}

let log: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  after.mockReset()
  log = vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => log.mockRestore())

describe("認証の記録の掃除", () => {
  it("10 の表を 1 つずつ掃除する", async () => {
    const { db, deleted } = fakeDb()
    await purgeAuthRecords(db, NOW)
    expect(deleted).toEqual(TABLES)
  })

  it("1 つの表で失敗しても残りを続け、投げず、ログに値を出さない", async () => {
    const { db, deleted } = fakeDb(["login_events", "otp_events", "auth_sessions"])
    await expect(purgeAuthRecords(db, NOW)).resolves.toBeUndefined()
    expect(deleted).toEqual(TABLES)
    expect(log).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(log.mock.calls)).not.toContain("203.0.113.5")
  })

  it("退会（#360）は、期限を過ぎた記録を消した後に実行し、失敗しても投げない", async () => {
    const { db, deleted } = fakeDb([], 1)
    await expect(purgeAuthRecords(db, NOW)).resolves.toBeUndefined()
    expect(deleted).toEqual(TABLES)
    // 偽の DB では実行できない。だれの退会かは、ログに出さない
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0][0])).toContain("退会の実行に失敗しました")
    expect(String(log.mock.calls[0][0])).not.toContain("departing-0")
  })

  it("1 日に 1 回まで流す（ログインと同期で同じ回数を使い、DB が違えば別に数える）", async () => {
    const { db, deleted } = fakeDb()
    await purgeAuthRecordsDaily(db, NOW)
    purgeAuthRecordsInBackground(db, new Date(NOW.getTime() + 24 * HOUR - 1))
    await after.mock.calls[0][0]
    expect(deleted).toHaveLength(TABLES.length)
    await purgeAuthRecordsDaily(db, new Date(NOW.getTime() + 24 * HOUR))
    expect(deleted).toHaveLength(TABLES.length * 2)

    const other = fakeDb()
    await purgeAuthRecordsDaily(other.db, NOW)
    expect(other.deleted).toHaveLength(TABLES.length)
  })

  it("応答の後まで続くように after に渡し、リクエストの外で after が投げても掃除は進む", async () => {
    const inRequest = fakeDb()
    purgeAuthRecordsInBackground(inRequest.db, NOW)
    expect(after).toHaveBeenCalledWith(expect.any(Promise))

    after.mockImplementation(() => {
      throw new Error("outside a request scope")
    })
    const { db, deleted } = fakeDb(TABLES)
    expect(() => purgeAuthRecordsInBackground(db, NOW)).not.toThrow()
    await vi.waitFor(() => expect(deleted).toEqual(TABLES))
  })
})
