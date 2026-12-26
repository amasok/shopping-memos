// @vitest-environment node
import { describe, expect, it } from "vitest"
import type { SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import { SyncWriteTimedOutError } from "../application/errors"
import { PULL_LOOKBACK_SECONDS, SYNC_WRITE_LIMITS, withinSyncWriteWindow } from "../infrastructure/syncWriteWindow"

const dialect = new PgDialect()

/** 流した SQL と work の順を記録する。elapsedMs は、DB の時計で見た、始まってからの時間 */
function fakeTx(elapsedMs: unknown) {
  const steps: string[] = []
  const execute = async (query: SQL) => {
    const { sql, params } = dialect.sqlToQuery(query)
    steps.push([sql, ...params].join(" "))
    return [{ elapsedMs }]
  }
  return { tx: { execute } as unknown as Parameters<typeof withinSyncWriteWindow>[0], steps }
}

describe("withinSyncWriteWindow（同期の行を書くトランザクションの時間の上限）", () => {
  it("確定してよい長さと、次の SQL を待つ長さを足しても、pull がさかのぼる幅より短い", () => {
    const { totalMs, idleMs } = SYNC_WRITE_LIMITS
    expect(totalMs + idleMs).toBeLessThan(PULL_LOOKBACK_SECONDS * 1000)
  })

  it("上限を付けてから work を流し、最後に DB の時計で確かめて、work の結果を返す", async () => {
    const { tx, steps } = fakeTx(0)
    const result = await withinSyncWriteWindow(tx, async () => {
      steps.push("work")
      return "done"
    })
    expect(result).toBe("done")
    expect(steps).toHaveLength(3)
    expect(steps[0]).toContain("set_config('statement_timeout', $1, true)")
    expect(steps[0]).toContain("set_config('idle_in_transaction_session_timeout', $2, true)")
    expect(steps[0]).toMatch(/30000ms 10000ms$/)
    expect(steps[1]).toBe("work")
    expect(steps[2]).toContain("clock_timestamp() - now()")
  })

  it("45 秒ちょうどなら確定し、超えていたら（時間が読めないときも）投げて取り消す", async () => {
    const run = (elapsedMs: unknown) => withinSyncWriteWindow(fakeTx(elapsedMs).tx, async () => "done")
    await expect(run(45_000)).resolves.toBe("done")
    await expect(run(45_001)).rejects.toBeInstanceOf(SyncWriteTimedOutError)
    await expect(run(undefined)).rejects.toBeInstanceOf(SyncWriteTimedOutError)
  })

  it("work が失敗したら、そのエラーをそのまま投げ、時間は確かめない", async () => {
    const { tx, steps } = fakeTx(0)
    const failure = new Error("work failed")
    await expect(withinSyncWriteWindow(tx, () => Promise.reject(failure))).rejects.toBe(failure)
    expect(steps).toHaveLength(1)
  })
})
