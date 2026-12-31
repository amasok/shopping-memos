// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { getTableName, type SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import { TRPCError } from "@trpc/server"
import type { SyncPushOperation } from "@/shared/schemas/sync"

/**
 * sync.push の時間切れ（#388）を、ロールバックする小さな疑似 DB で確かめる。
 * 時間切れの操作は記録ごと取り消され、再送で当たる。前の操作は duplicate になる
 */
const state = vi.hoisted(() => ({
  tables: new Map<string, Map<string, Record<string, unknown>>>(),
  /** トランザクションの順に、時間の確かめで返す経過時間（なくなれば 0） */
  elapsed: [] as number[],
  /** この回数だけ、行のグループがロックに入っていないことにする（ScopeChanged） */
  unlockedReads: 0,
  transactions: 0,
}))

vi.mock("@/infrastructure/db/drizzle/client", async () => {
  const dialect = new PgDialect()
  const table = (t: unknown) => {
    const name = getTableName(t as Parameters<typeof getTableName>[0])
    if (!state.tables.has(name)) state.tables.set(name, new Map())
    return state.tables.get(name)!
  }
  const idOf = (where: SQL) => String(dialect.sqlToQuery(where).params[0])
  const tx = {
    select: () => ({
      from: (t: unknown) => ({
        where: (where: SQL) => {
          const row = table(t).get(idOf(where))
          const rows = row ? [row] : []
          return Object.assign(Promise.resolve(rows), { for: () => Promise.resolve(rows) })
        },
      }),
    }),
    insert: (t: unknown) => ({
      values: (values: Record<string, unknown>) => {
        const write = () => table(t).set(String(values.id), { deletedAt: null, ...values })
        return {
          onConflictDoNothing: () => ({
            returning: async () => {
              if (table(t).has(String(values.id))) return []
              write()
              return [{ id: values.id }]
            },
          }),
          then: (resolve: (v: unknown) => unknown) => {
            write()
            return resolve(undefined)
          },
        }
      },
    }),
    update: (t: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: async (where: SQL) => {
          const row = table(t).get(idOf(where))
          if (row) Object.assign(row, values)
        },
      }),
    }),
    execute: async (query: SQL) => {
      const { sql } = dialect.sqlToQuery(query)
      return [{ now: new Date("2026-06-01T00:00:00.000Z"), elapsedMs: sql.includes("clock_timestamp") ? (state.elapsed.shift() ?? 0) : 0 }]
    },
  }
  const transaction = async (cb: (t: unknown) => unknown) => {
    state.transactions++
    const before = structuredClone(state.tables)
    try {
      return await cb(tx)
    } catch (error) {
      state.tables = before
      throw error
    }
  }
  return { db: { ...tx, transaction } }
})

vi.mock("@/modules/e2ee/infrastructure/groupEncryptionState", async () => {
  const { encryptedGroups } = await import("./helpers/encryptedGroups")
  return {
    ...encryptedGroups,
    lockGroupsForWrite: async (tx: unknown, ids: readonly string[]) => {
      const groups = await encryptedGroups.lockGroupsForWrite(tx, ids)
      return { size: groups.size, get: (id: string) => (state.unlockedReads-- > 0 ? undefined : groups.get(id)) }
    },
  }
})
vi.mock("@/infrastructure/db/ownership", () => ({ canAccessScope: async () => true }))

import { SyncWriteTimedOutError } from "@/infrastructure/db/errors"
import { toClientError } from "@/infrastructure/trpc/error-format"
import { syncPushService } from "../application/services/SyncPushService"
import { GROUP_VALUE } from "./helpers/encryptedGroups"

const ME = "user-me"
const createTag = (patch: Record<string, unknown> = {}): SyncPushOperation => ({
  opId: crypto.randomUUID(),
  entityId: crypto.randomUUID(),
  entity: "tag",
  type: "create",
  clientTime: "2026-01-01T00:00:00.000Z",
  patch: { name: "食品", ...patch },
})
const rows = (name: string) => state.tables.get(name) ?? new Map<string, Record<string, unknown>>()
const statuses = async (ops: SyncPushOperation[]) =>
  (await syncPushService.push(ME, ops)).results.map((r) => [r.status, r.reason])

beforeEach(() => {
  state.tables = new Map([["users", new Map([[ME, { id: ME }]])]])
  state.elapsed = []
  state.unlockedReads = 0
  state.transactions = 0
})

describe("sync.push の時間切れと再送（#388）", () => {
  it("途中で時間切れになった操作は記録も残らず、再送で当たる。前の操作は duplicate、後ろは初めて当たる", async () => {
    const ops = [createTag(), createTag(), createTag()]
    state.elapsed = [0, 45_001]

    await expect(syncPushService.push(ME, ops)).rejects.toBeInstanceOf(SyncWriteTimedOutError)
    expect([...rows("tags").keys()]).toEqual([ops[0].entityId])
    expect([...rows("sync_operations").keys()]).toEqual([ops[0].opId])

    expect(await statuses(ops)).toEqual([
      ["duplicate", "applied"],
      ["applied", undefined],
      ["applied", undefined],
    ])
    expect(rows("tags").size).toBe(3)
  })

  it("rejected の操作が時間切れになっても記録は残らず、再送では duplicate でなく rejected になる", async () => {
    const op = createTag({ name: "" })
    state.elapsed = [45_001]

    await expect(syncPushService.push(ME, [op])).rejects.toBeInstanceOf(SyncWriteTimedOutError)
    expect(rows("sync_operations").size).toBe(0)
    expect(await statuses([op])).toEqual([["rejected", "invalid_patch"]])
  })

  it("duplicate の確認が時間切れになっても、最初の記録は変わらず、次の再送は duplicate になる", async () => {
    const op = createTag()
    await statuses([op])
    state.elapsed = [45_001]

    await expect(syncPushService.push(ME, [op])).rejects.toBeInstanceOf(SyncWriteTimedOutError)
    expect(await statuses([op])).toEqual([["duplicate", "applied"]])
  })

  it("グループが替わってやり直した回にも上限がかかり、時間切れはやり直さない", async () => {
    const op = createTag({ name: GROUP_VALUE, groupId: crypto.randomUUID() })
    state.unlockedReads = 1
    state.elapsed = [45_001]

    await expect(syncPushService.push(ME, [op], 4)).rejects.toBeInstanceOf(SyncWriteTimedOutError)
    expect(state.transactions).toBe(2)
    expect(rows("tags").size).toBe(0)
    expect(rows("sync_operations").size).toBe(0)
  })

  it("時間切れは端末向けの表に入れない（500 のままで、本番では文言が隠れる）", () => {
    const error = new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: new SyncWriteTimedOutError() })
    expect(toClientError(error)).toBeNull()
  })
})
