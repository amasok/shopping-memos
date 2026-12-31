// @vitest-environment node
import type { SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import type { Notice } from "../domain/notificationKinds"

const dispatchPush = vi.hoisted(() => vi.fn(async () => {}))
vi.mock("../infrastructure/dispatchPush", () => ({ dispatchPush }))

import { runWithNotices } from "../infrastructure/runWithNotices"

/** お知らせを書く文の数（#455）。書いた結果とロックは runWithNotices.db.test.ts で確かめる */
const NOW = new Date("2026-12-31T00:00:00Z")
const by = { userId: "hanako", itemCount: 2 }
const NOTICE: Notice = { kind: "group_agent_items_added", groupId: "group", by }

let inserted: { id: string; user_id: string; details: unknown }[]
const execute = vi.fn<(query: SQL) => Promise<unknown>>()
const tx = { execute }
const db = { transaction: (work: (tx: unknown) => unknown) => work(tx) } as unknown as DrizzleDB
const statements = () => execute.mock.calls.map(([query]) => new PgDialect().sqlToQuery(query))
const add = (userIds: string[], notice: Notice) => runWithNotices(db, (_tx, notices) => notices.add(userIds, notice, NOW))

beforeEach(() => {
  dispatchPush.mockClear()
  execute.mockReset().mockImplementation(async () => (execute.mock.calls.length === 1 ? inserted : []))
})

describe("グループの商品への操作のお知らせ", () => {
  it("人数が多くても、人ごとに違う内訳を 1 文でまとめて書き、書けた全員にプッシュを送る", async () => {
    const before = [{ userId: "taro", itemCount: 1, deleted: [] }]
    const userIds = Array.from({ length: 200 }, (_, i) => `user-${i}`)
    inserted = userIds.map((user_id, i) => ({ id: `notice-${i}`, user_id, details: i === 0 ? before : null }))
    await add(userIds, NOTICE)

    expect(execute).toHaveBeenCalledTimes(2)
    const { sql, params } = statements()[1]
    expect(sql).toContain('UPDATE "notifications" SET details')
    expect(params).toHaveLength(1)
    const mine = { ...by, deleted: [] }
    expect(JSON.parse(params[0] as string)).toEqual(
      userIds.map((_, i) => ({ id: `notice-${i}`, details: i === 0 ? [...before, mine] : [mine] }))
    )
    expect(dispatchPush).toHaveBeenCalledExactlyOnceWith(
      db,
      userIds.map((userId) => ({ userId, kind: NOTICE.kind, groupId: "group" }))
    )
  })

  it("受け取る人が 1 人も残っていなければ、内訳を書かず、プッシュも送らない", async () => {
    inserted = []
    await add(["gone"], NOTICE)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(dispatchPush).not.toHaveBeenCalled()
  })

  it("人ごとの内訳を持たない種類では、内訳を書かない", async () => {
    inserted = [{ id: "notice", user_id: "user", details: null }]
    await add(["user"], { kind: "group_deleted", groupId: "group" })
    expect(execute).toHaveBeenCalledTimes(1)
  })
})
