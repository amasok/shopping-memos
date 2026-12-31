// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"

/**
 * 同期の行を書くトランザクションが、時間の上限（withinSyncWriteWindow）の中で流れること（#388）。
 * 時間切れで行が元に戻ることは、各経路の *.db.test.ts（実 DB）で確かめる。ここでは DB なしで、
 * 上限を超えたときに、トランザクションのコールバックが失敗して終わる（コミットしない）ことを確かめる
 */
const state = vi.hoisted(() => ({ elapsedMs: 0, statements: [] as string[], outcomes: [] as string[] }))

const fake = vi.hoisted(() => {
  // どのメソッドを呼んでも自分を返し、await すると 0 行になるクエリビルダー
  const tx: Record<string | symbol, unknown> = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then") return (resolve: (rows: unknown[]) => unknown) => resolve([])
        if (prop === "execute") return (query: SQL) => execute(query)
        return () => tx
      },
    }
  )
  let execute: (query: SQL) => Promise<unknown[]> = async () => []
  const db = {
    transaction: async (work: (t: unknown) => Promise<unknown>) => {
      try {
        const result = await work(tx)
        state.outcomes.push("commit")
        return result
      } catch (error) {
        state.outcomes.push("rollback")
        throw error
      }
    },
  }
  return { db, onExecute: (handler: typeof execute) => (execute = handler) }
})
vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: fake.db }))

import type { DrizzleDB } from "../drizzle/client"
import { SyncWriteTimedOutError } from "../errors"
import { MigrationService } from "@/modules/e2ee/application/services/MigrationService"
import { DrizzleKeySetRepository } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import { executeAccountDeletion } from "@/modules/identity/infrastructure/accountDeletionExecution"
import { groupRepository } from "@/modules/identity/infrastructure/repositories/DrizzleGroupRepository"

const db = fake.db as unknown as DrizzleDB
const dialect = new PgDialect()
const checksTime = () => state.statements.some((text) => text.includes("clock_timestamp()"))

beforeEach(() => {
  state.elapsedMs = 0
  state.statements = []
  state.outcomes = []
  fake.onExecute(async (query) => {
    state.statements.push(dialect.sqlToQuery(query).sql)
    return [{ elapsedMs: state.elapsedMs }]
  })
})

const writing: [string, () => Promise<unknown>][] = [
  ["グループの削除", () => groupRepository.delete("g")],
  ["退会の実行", () => executeAccountDeletion(db, "u", { now: new Date(), environment: "test" })],
  [
    "鍵の組のロック（同期の行を書くとき）",
    () => new DrizzleKeySetRepository(db).withLock("u", { create: false, writesSyncRows: true }, async () => "done"),
  ],
]

describe("同期の行を書くトランザクションの時間の上限", () => {
  it.each(writing)("%s: 45 秒ちょうどなら確定する", async (_name, run) => {
    state.elapsedMs = 45_000
    await run()
    expect(state.outcomes).toEqual(["commit"])
    expect(state.statements[0]).toContain("idle_in_transaction_session_timeout")
    expect(state.statements.at(-1)).toContain("clock_timestamp()")
  })

  it.each(writing)("%s: 超えていたら取り消し、やり直さずに投げる", async (_name, run) => {
    state.elapsedMs = 45_001
    await expect(run()).rejects.toBeInstanceOf(SyncWriteTimedOutError)
    expect(state.outcomes).toEqual(["rollback"])
  })

  it("個人の行の暗号化し直しは、同期の行を書くものとしてロックする", async () => {
    state.elapsedMs = 45_001
    const repository = new DrizzleKeySetRepository(db)
    const withLock = vi.spyOn(repository, "withLock")
    // 鍵の組がないので断られる。時間を確かめるかは、ロックの指定で決まる
    await expect(new MigrationService({ repository }).reencrypt("u", [])).rejects.toThrow()
    expect(withLock).toHaveBeenCalledWith("u", { create: false, writesSyncRows: true }, expect.any(Function))
  })

  it.each<[string, () => Promise<unknown>]>([
    ["鍵の組のロック（既定）", () => new DrizzleKeySetRepository(db).withLock("u", { create: false }, async () => "done")],
    ["メンバーを外す", () => groupRepository.removeMember("g", "u", "owner")],
  ])("%s: 同期の行を書かないので、時間は確かめない", async (_name, run) => {
    state.elapsedMs = 45_001
    await run()
    expect(state.outcomes).toEqual(["commit"])
    expect(checksTime()).toBe(false)
  })
})
