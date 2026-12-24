import { describe, expect, it, vi } from "vitest"

vi.mock("next/server", () => ({ after: vi.fn() }))

import { purgeAuthRecordsDaily } from "../infrastructure/authRecordPurge"

/** 掃除の回数の制限を、同時の呼び出しと時計のずれで壊しにいく（#306 の D6） */
const NOW = new Date("2026-12-22T03:00:00.000Z")

function fakeDb() {
  let steps = 0
  const statement = () => ({
    where() {
      steps++
      const done = Promise.resolve([])
      return Object.assign(done, { returning: () => done })
    },
  })
  const db = {
    // 期限を過ぎた退会（#360）はない
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }),
    transaction: (work: (tx: unknown) => Promise<unknown>) => work(db),
    delete: statement,
    // 外部のエージェントの包み（#304）は、行を残して NULL にする
    update: () => ({ set: statement }),
  }
  return { db: db as never, count: () => steps }
}

describe("認証の記録の掃除の回数", () => {
  it("同時に何度呼んでも、掃除は 1 回だけ", async () => {
    const { db, count } = fakeDb()
    await Promise.all(Array.from({ length: 20 }, () => purgeAuthRecordsDaily(db, NOW)))
    expect(count()).toBe(10)
  })

  it("時計が戻っても、何度も掃除しない", async () => {
    const { db, count } = fakeDb()
    await purgeAuthRecordsDaily(db, NOW)
    await purgeAuthRecordsDaily(db, new Date(NOW.getTime() - 60 * 60 * 1000))
    expect(count()).toBe(10)
  })
})
