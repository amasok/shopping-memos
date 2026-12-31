import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { getTableName } from "drizzle-orm"

/**
 * #90: PostgreSQL では、トランザクション内で 1 文が失敗すると、ROLLBACK TO SAVEPOINT するまで
 * 以降の文がすべて "current transaction is aborted" で失敗する。その挙動を再現するモックで、
 * 重複 ID が 1 件あっても、ほかのデータはマージされることを確かめる。
 */

const state = vi.hoisted(() => ({ db: null as unknown }))

// 鍵の組のない利用者として動かす（#299。鍵の状態ごとの受け付けは実 DB のテストで確かめる）
vi.mock("@/modules/e2ee/infrastructure/DrizzleKeySetRepository", () => ({ lockKeySetForWrite: async () => null }))
vi.mock("@/modules/e2ee/infrastructure/groupEncryptionState", async () => (await import("./helpers/encryptedGroups")).encryptedGroups)
vi.mock("@/infrastructure/db/drizzle/client", () => ({
  db: new Proxy({}, { get: (_t, prop) => (state.db as never)[prop] }),
}))

/** 既存レコードの所有者（findEntityScope の結果）。既定では見つからない（null） */
const owners = vi.hoisted(() => new Map<string, { userId: string | null; groupId: string | null }>())
vi.mock("@/modules/sync/infrastructure/entityAccess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/sync/infrastructure/entityAccess")>()
  return {
    ...actual,
    findEntityScope: vi.fn(async (_executor: unknown, _entity: string, id: string) => owners.get(id) ?? null),
  }
})

/** サーバーにあるこのユーザーの個人タグ（名前 → ID）。タグの SELECT に返す（名前でまとめないことを確かめるため） */
const tagsByName = vi.hoisted(() => new Map<string, string>())

import { PgDialect } from "drizzle-orm/pg-core"
import { DataMergeService } from "../application/services/DataMergeService"
import { MergeTimedOutError } from "../application/errors"
import { findEntityScope } from "../infrastructure/entityAccess"
import type { MergeData } from "@/shared/schemas/sync"

const dialect = new PgDialect()

type Row = { table: string; id?: string; values: Record<string, unknown> }

/** statement_timeout で止められた SQL のエラー（drizzle が包んだ形） */
const statementTimeout = () =>
  Object.assign(new Error("Failed query"), {
    cause: Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }),
  })

/**
 * 重複 ID の INSERT が失敗し、SAVEPOINT で囲まなければ以降の文が全部失敗する疑似 DB。
 * clock.elapsedMs は、DB の時計で見た、始まってからの時間。clock.stuckId の行の INSERT は時間切れになる（#404）
 */
function createPgLikeDb(existing: Array<{ table: string; id: string }>, clock: { elapsedMs: number; stuckId?: string } = { elapsedMs: 0 }) {
  const committed: Row[] = []
  /** 流した SQL（INSERT は "insert 表"）の順 */
  const statements: string[] = []
  const exists = (rows: Array<{ table: string; id?: string }>, table: string, id?: string) =>
    id !== undefined && rows.some((r) => r.table === table && r.id === id)

  const makeScope = (pending: Row[]) => {
    const scope = { aborted: false }
    const guard = () => {
      if (scope.aborted) {
        throw new Error("current transaction is aborted, commands ignored until end of transaction block")
      }
    }
    const api = {
      execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
        guard()
        const { sql, params } = dialect.sqlToQuery(query)
        statements.push([sql, ...params].join(" "))
        return [{ elapsedMs: clock.elapsedMs }]
      },
      select: () => ({
        from: (table: unknown) => ({
          where: (where: Parameters<typeof dialect.sqlToQuery>[0]) => {
            guard()
            // タグを読むクエリには、tagsByName に登録したタグを返す。
            // 名前は暗号化されるので、名前を SQL の条件に入れていないことも確かめる（#297）
            let rows: unknown[] = []
            if (getTableName(table as Parameters<typeof getTableName>[0]) === "tags") {
              const { sql } = dialect.sqlToQuery(where)
              if (sql.includes('"tags"."name"')) throw new Error("tags.name を SQL の条件に使っている")
              rows = [...tagsByName].map(([name, id]) => ({ id, name }))
            }
            const result = Promise.resolve<unknown[]>(rows) as Promise<unknown[]> & { limit: () => Promise<unknown[]> }
            result.limit = () => Promise.resolve(rows)
            return result
          },
        }),
      }),
      insert: (table: unknown) => ({
        values: async (values: Record<string, unknown>) => {
          guard()
          const name = getTableName(table as Parameters<typeof getTableName>[0])
          const id = typeof values.id === "string" ? values.id : undefined
          statements.push(`insert ${name}`)
          if (id !== undefined && id === clock.stuckId) {
            scope.aborted = true
            throw statementTimeout()
          }
          if (
            name !== "sync_operations" &&
            name !== "item_tags" &&
            (exists(existing, name, id) || exists(committed, name, id) || exists(pending, name, id))
          ) {
            scope.aborted = true
            // drizzle は PG のエラーを DrizzleQueryError で包み、元のエラー（code など）を cause に入れる
            throw Object.assign(new Error(`Failed query: insert into "${name}" ...`), {
              cause: Object.assign(new Error(`duplicate key value violates unique constraint "${name}_pkey"`), {
                code: "23505",
                constraint_name: `${name}_pkey`,
                table_name: name,
                detail: `Key (id)=(${id}) already exists.`,
              }),
            })
          }
          pending.push({ table: name, id, values })
        },
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => {
              guard()
              return [{ id: "x" }]
            },
          }),
        }),
      }),
      transaction: async (cb: (t: unknown) => Promise<void>) => {
        guard()
        const sub: Row[] = []
        const child = makeScope(sub)
        // 成功なら RELEASE SAVEPOINT、失敗なら ROLLBACK TO SAVEPOINT（sub を捨て、親の状態は壊さない）
        await cb(child.api)
        pending.push(...sub)
      },
    }
    return { api, scope }
  }

  const db = {
    transaction: async (cb: (t: unknown) => Promise<void>) => {
      const pending: Row[] = []
      const { api, scope } = makeScope(pending)
      await cb(api)
      if (scope.aborted) {
        // 失敗した文が SAVEPOINT で囲まれていなければ COMMIT も失敗する
        throw new Error("commit failed: transaction is aborted")
      }
      committed.push(...pending)
    },
  }
  return { db, committed, statements }
}

const NOW = new Date("2026-01-01T00:00:00Z")
const emptyData: MergeData = { items: [], tags: [], lists: [], listItems: [], history: [] }

const tag = (id: string, name: string) => ({ id, name, createdAt: NOW })
const item = (id: string, name: string, tagIds: string[] = []) => ({
  id,
  name,
  quantity: 1,
  tagIds,
  createdAt: NOW,
})

describe("DataMergeService.merge: 時間の上限 (#404)", () => {
  const data: MergeData = { ...emptyData, tags: [tag("t-time", "食品")], items: [item("i-time", "牛乳", ["t-time"]), item("i-next", "パン")] }
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    owners.clear()
    vi.restoreAllMocks()
  })

  it("始まってから 45 秒を超えていたら取り消して何も残さず、45 秒ちょうどなら確定する", async () => {
    const clock = { elapsedMs: 45_001 }
    const fake = createPgLikeDb([], clock)
    state.db = fake.db
    await expect(new DataMergeService().merge("user-me", data)).rejects.toBeInstanceOf(MergeTimedOutError)
    expect(fake.committed).toEqual([])

    clock.elapsedMs = 45_000
    expect(await new DataMergeService().merge("user-me", data)).toMatchObject({ success: true, mergedCounts: { tags: 1, items: 2 } })
    expect(fake.committed.filter((r) => r.table === "items").map((r) => r.id)).toEqual(["i-time", "i-next"])
  })

  it("時間は DB の時計で、全部を書き終えた最後に確かめる。SQL と待ち時間の上限は最初に付ける", async () => {
    const fake = createPgLikeDb([])
    state.db = fake.db
    await new DataMergeService().merge("user-me", data)

    const first = fake.statements[0]
    expect(first).toContain("set_config('statement_timeout'")
    expect(first).toContain("set_config('idle_in_transaction_session_timeout'")
    expect(first).toMatch(/30000ms 10000ms$/)
    expect(fake.statements.at(-1)).toContain("clock_timestamp() - now()")
  })

  it("1 つの SQL が時間切れになったら、その 1 件の失敗にせず、全体を取り消す", async () => {
    const clock = { elapsedMs: 0, stuckId: "i-time" }
    const fake = createPgLikeDb([], clock)
    state.db = fake.db
    await expect(new DataMergeService().merge("user-me", data)).rejects.toBeInstanceOf(MergeTimedOutError)
    expect(fake.committed).toEqual([])
    // 時間切れの後の行は書きにいかない
    expect(fake.statements.filter((s) => s === "insert items")).toHaveLength(1)
  })

  it("取り込み済みかを調べる SQL が時間切れになっても、失敗の 1 件にせず、全体を取り消す", async () => {
    const fake = createPgLikeDb([{ table: "items", id: "i-time" }])
    state.db = fake.db
    vi.mocked(findEntityScope).mockRejectedValueOnce(statementTimeout())
    await expect(new DataMergeService().merge("user-me", data)).rejects.toBeInstanceOf(MergeTimedOutError)
    expect(fake.committed).toEqual([])
  })

  it("取り消しの後にやり直しても、前に確定した分と重ならない", async () => {
    const clock = { elapsedMs: 0 }
    const fake = createPgLikeDb([], clock)
    state.db = fake.db
    const chunks = [{ ...emptyData, items: [item("i-1", "牛乳")] }, { ...emptyData, items: [item("i-2", "パン")] }]
    await new DataMergeService().merge("user-me", chunks[0])
    clock.elapsedMs = 60_000
    await expect(new DataMergeService().merge("user-me", chunks[1])).rejects.toBeInstanceOf(MergeTimedOutError)

    // 端末は最初から送り直す
    clock.elapsedMs = 0
    owners.set("i-1", { userId: "user-me", groupId: null })
    const again = [await new DataMergeService().merge("user-me", chunks[0]), await new DataMergeService().merge("user-me", chunks[1])]
    expect(again.map((r) => [r.mergedCounts.items, r.alreadyMergedCount, r.failedCount])).toEqual([[0, 1, 0], [1, 0, 0]])
    expect(fake.committed.filter((r) => r.table === "items").map((r) => r.id)).toEqual(["i-1", "i-2"])
  })
})

describe("DataMergeService.merge: 1 件の失敗が全体を壊さない (#90)", () => {
  it("重複 ID のタグが 1 件あっても、ほかのタグ・アイテムはマージされ、重複した分だけが errors になる", async () => {
    const fake = createPgLikeDb([{ table: "tags", id: "tag-dup" }])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      tags: [tag("tag-dup", "重複"), tag("tag-new", "新規")],
      items: [item("item-1", "牛乳")],
    })

    expect(result.mergedCounts).toMatchObject({ tags: 1, items: 1 })
    expect(result.errors).toEqual(["タグ tag-dup のマージに失敗"])
    expect(result.success).toBe(false)
    const ids = fake.committed.filter((r) => r.table === "tags").map((r) => r.id)
    expect(ids).toEqual(["tag-new"])
    expect(fake.committed.some((r) => r.table === "items" && r.id === "item-1")).toBe(true)
  })

  it("重複したアイテムが 1 件あっても、後続のアイテム・リスト・リストアイテムがマージされる", async () => {
    const fake = createPgLikeDb([{ table: "items", id: "item-dup" }])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      items: [item("item-dup", "重複"), item("item-ok", "パン")],
      lists: [{ id: "list-1", name: "リスト", status: "in_progress", createdAt: NOW }],
      listItems: [
        { id: "li-1", listId: "list-1", name: "パン", quantity: 1, tagIds: [], checked: false, createdAt: NOW },
      ],
    })

    expect(result.mergedCounts).toMatchObject({ items: 1, lists: 1, listItems: 1 })
    expect(result.errors).toEqual(["アイテム item-dup のマージに失敗"])
    expect(result.errors.some((e) => e.startsWith("マージ処理に失敗しました"))).toBe(false)
  })

  it("失敗したアイテムの同期ログ・タグ関連は残らない（その分だけロールバックされる）", async () => {
    const fake = createPgLikeDb([{ table: "items", id: "item-dup" }])
    state.db = fake.db

    await new DataMergeService().merge("user-me", {
      ...emptyData,
      items: [item("item-dup", "重複")],
    })

    expect(fake.committed.filter((r) => r.table === "sync_operations")).toHaveLength(0)
  })

  it("重複したリストは、そのリストを後続の履歴・リストアイテムの許可対象にしない", async () => {
    const fake = createPgLikeDb([{ table: "shopping_lists", id: "list-dup" }])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      lists: [{ id: "list-dup", name: "重複", status: "in_progress", createdAt: NOW }],
      listItems: [
        { id: "li-1", listId: "list-dup", name: "x", quantity: 1, tagIds: [], checked: false, createdAt: NOW },
      ],
    })

    expect(result.mergedCounts.lists).toBe(0)
    expect(result.mergedCounts.listItems).toBe(0)
  })

  it("全件が成功するときは success: true でエラーなし", async () => {
    const fake = createPgLikeDb([])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      tags: [tag("t1", "食品")],
      items: [item("i1", "牛乳", ["t1"])],
    })

    expect(result).toMatchObject({
      success: true,
      errors: [],
      mergedCounts: { tags: 1, items: 1 },
    })
  })
})

describe("DataMergeService.merge: 分割送信の再試行と件数 (#116)", () => {
  it("同じユーザーが取り込み済みの同じ ID は、失敗に数えず取り込み済みとして数える", async () => {
    owners.clear()
    owners.set("tag-done", { userId: "user-me", groupId: null })
    owners.set("item-done", { userId: "user-me", groupId: null })
    const fake = createPgLikeDb([
      { table: "tags", id: "tag-done" },
      { table: "items", id: "item-done" },
    ])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      tags: [tag("tag-done", "食品"), tag("tag-new", "日用品")],
      items: [item("item-done", "牛乳")],
    })

    expect(result).toMatchObject({
      success: true,
      failedCount: 0,
      alreadyMergedCount: 2,
      fatal: false,
      errors: [],
      mergedCounts: { tags: 1, items: 0 },
    })
  })

  it("ほかのユーザー・グループのレコードと ID が重なったアイテムは、失敗として数える", async () => {
    owners.clear()
    owners.set("item-other", { userId: "user-other", groupId: null })
    owners.set("item-group", { userId: "user-me", groupId: "group-1" })
    const fake = createPgLikeDb([
      { table: "items", id: "item-other" },
      { table: "items", id: "item-group" },
    ])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      items: [item("item-other", "牛乳"), item("item-group", "卵")],
    })

    expect(result.failedCount).toBe(2)
    expect(result.alreadyMergedCount).toBe(0)
    expect(result.errors).toHaveLength(2)
    expect(result.idMappings).toEqual([])
  })

  it("タグの関連付けだけのスキップは、レコード単位の失敗に数えない", async () => {
    owners.clear()
    const fake = createPgLikeDb([])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      items: [item("i1", "牛乳", ["tag-missing"])],
    })

    expect(result.mergedCounts.items).toBe(1)
    expect(result.failedCount).toBe(0)
    expect(result.errors).toEqual([expect.stringContaining("タグの関連付けをスキップ")])
  })

  it("リストにアクセスできないリストアイテムは、レコード単位の失敗に数える", async () => {
    owners.clear()
    const fake = createPgLikeDb([])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      listItems: [
        { id: "li-1", listId: "list-missing", name: "x", quantity: 1, tagIds: [], checked: false, createdAt: NOW },
      ],
    })

    expect(result.failedCount).toBe(1)
  })

  it("トランザクション全体が失敗したら fatal にし、取り込んだ件数は 0 にする", async () => {
    owners.clear()
    state.db = {
      transaction: async () => {
        throw new Error("connection lost")
      },
    }
    vi.spyOn(console, "error").mockImplementation(() => {})

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      tags: [tag("t1", "食品")],
    })

    expect(result.fatal).toBe(true)
    expect(result.mergedCounts).toEqual({ items: 0, tags: 0, lists: 0, listItems: 0, history: 0 })
  })
})

describe("DataMergeService.merge: ゲストのタグの ID がほかのユーザーのタグと重なった場合", () => {
  const otherOwner = { userId: "user-other", groupId: null }

  it("新しい ID で作り、アイテムのタグもその ID に付け替える（失敗にしない）", async () => {
    owners.clear()
    tagsByName.clear()
    owners.set("tag-guest", otherOwner)
    const fake = createPgLikeDb([{ table: "tags", id: "tag-guest" }])
    state.db = fake.db
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      tags: [tag("tag-guest", "食品")],
      items: [item("item-1", "牛乳", ["tag-guest"])],
    })

    expect(result).toMatchObject({ success: true, failedCount: 0, errors: [], mergedCounts: { tags: 1, items: 1 } })
    expect(result.idMappings).toHaveLength(1)
    const [mapping] = result.idMappings
    expect(mapping).toMatchObject({ entity: "tag", localId: "tag-guest" })
    expect(mapping.serverId).not.toBe("tag-guest")

    const createdTag = fake.committed.find((r) => r.table === "tags")
    expect(createdTag?.id).toBe(mapping.serverId)
    expect(createdTag?.values).toMatchObject({ name: "食品", userId: "user-me" })
    // アイテムのタグは新しい ID に付け替わる（ほかのユーザーのタグは指さない）
    const link = fake.committed.find((r) => r.table === "item_tags")
    expect(link?.values).toEqual({ itemId: "item-1", tagId: mapping.serverId })
    // 付け替えたので、失敗のログは出ない
    expect(errorLog).not.toHaveBeenCalled()
    errorLog.mockRestore()
  })

  it("同じ名前の個人タグがあっても、それにはまとめず新しい ID で作る（リストアイテムの tagIds も付け替える。#298）", async () => {
    owners.clear()
    tagsByName.clear()
    owners.set("tag-guest", otherOwner)
    tagsByName.set("食品", "tag-mine")
    const fake = createPgLikeDb([{ table: "tags", id: "tag-guest" }])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      tags: [tag("tag-guest", "食品")],
      lists: [{ id: "list-1", name: "リスト", status: "in_progress", createdAt: NOW }],
      listItems: [
        { id: "li-1", listId: "list-1", name: "牛乳", quantity: 1, tagIds: ["tag-guest", "tag-x"], checked: false, createdAt: NOW },
      ],
    })

    expect(result).toMatchObject({ failedCount: 0, mergedCounts: { tags: 1 } })
    expect(result.idMappings).toHaveLength(1)
    const [{ localId, serverId }] = result.idMappings
    expect(localId).toBe("tag-guest")
    expect(["tag-guest", "tag-mine"]).not.toContain(serverId)
    expect(fake.committed.filter((r) => r.table === "tags").map((r) => r.id)).toEqual([serverId])
    const listItem = fake.committed.find((r) => r.table === "list_items")
    expect(listItem?.values.tagIds).toEqual([serverId, "tag-x"])
  })

  it("同じユーザーが取り込み済みのタグは、付け替えず、失敗のログも出さない", async () => {
    owners.clear()
    tagsByName.clear()
    owners.set("tag-done", { userId: "user-me", groupId: null })
    const fake = createPgLikeDb([{ table: "tags", id: "tag-done" }])
    state.db = fake.db
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})

    const result = await new DataMergeService().merge("user-me", { ...emptyData, tags: [tag("tag-done", "食品")] })

    expect(result).toMatchObject({ failedCount: 0, alreadyMergedCount: 1, idMappings: [] })
    expect(errorLog).not.toHaveBeenCalled()
    errorLog.mockRestore()
  })

  it("本当に失敗したときは、ログに PG の code・制約名・テーブル名を残し、値（detail）は出さない", async () => {
    owners.clear()
    tagsByName.clear()
    owners.set("item-other", otherOwner)
    const fake = createPgLikeDb([{ table: "items", id: "item-other" }])
    state.db = fake.db
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})

    await new DataMergeService().merge("user-me", { ...emptyData, items: [item("item-other", "牛乳")] })

    expect(errorLog).toHaveBeenCalledTimes(1)
    const line = String(errorLog.mock.calls[0][0])
    expect(line).toContain("item:item-other")
    expect(line).toContain("code=23505 constraint=items_pkey table=items")
    expect(line).not.toContain("unknown")
    expect(line).not.toContain("Key (id)")
    expect(line).not.toContain("user-me")
    errorLog.mockRestore()
  })
})

describe("DataMergeService.merge: タグを名前でまとめない（突き合わせは端末がする。#298）", () => {
  it("サーバーはゲストのタグを名前でまとめない", async () => {
    owners.clear()
    tagsByName.clear()
    tagsByName.set("食品", "tag-mine")
    const fake = createPgLikeDb([{ table: "tags", id: "tag-mine" }])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      tags: [tag("tag-guest", "食品")],
      items: [item("item-1", "牛乳", ["tag-guest"])],
    })

    expect(result).toMatchObject({ failedCount: 0, errors: [], mergedCounts: { tags: 1, items: 1 }, idMappings: [] })
    expect(fake.committed.filter((r) => r.table === "tags").map((r) => r.id)).toEqual(["tag-guest"])
    expect(fake.committed.find((r) => r.table === "item_tags")?.values).toEqual({ itemId: "item-1", tagId: "tag-guest" })
  })

  it("同じ名前のタグが 2 つ届いても、それぞれを取り込む", async () => {
    owners.clear()
    tagsByName.clear()
    const fake = createPgLikeDb([])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      tags: [tag("tag-a", "食品"), tag("tag-b", "食品")],
      items: [item("item-1", "牛乳", ["tag-a"]), item("item-2", "卵", ["tag-b"])],
    })

    expect(result).toMatchObject({ failedCount: 0, mergedCounts: { tags: 2, items: 2 }, idMappings: [] })
    expect(fake.committed.filter((r) => r.table === "item_tags").map((r) => r.values)).toEqual([
      { itemId: "item-1", tagId: "tag-a" },
      { itemId: "item-2", tagId: "tag-b" },
    ])
  })
})

describe("DataMergeService.merge: 取り込めなかったレコードの位置 (#144)", () => {
  it("失敗したレコードを、エンティティと data の配列での位置で返す（failedCount と同じ件数）", async () => {
    owners.clear()
    tagsByName.clear()
    owners.set("item-other", { userId: "user-other", groupId: null })
    const fake = createPgLikeDb([{ table: "items", id: "item-other" }])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      items: [item("item-ok", "牛乳"), item("item-other", "卵")],
      listItems: [
        { id: "li-1", listId: "list-missing", name: "x", quantity: 1, tagIds: [], checked: false, createdAt: NOW },
      ],
      history: [{ id: "h-1", listId: "list-missing", purchasedAt: NOW }],
    })

    expect(result.failedRecords).toEqual([
      { entity: "items", index: 1 },
      { entity: "listItems", index: 0 },
      { entity: "history", index: 0 },
    ])
    expect(result.failedCount).toBe(result.failedRecords.length)
  })

  it("取り込み済み・タグの付け替えは、失敗の位置に入れない", async () => {
    owners.clear()
    tagsByName.clear()
    owners.set("tag-done", { userId: "user-me", groupId: null })
    owners.set("tag-foreign", { userId: "user-other", groupId: null })
    const fake = createPgLikeDb([
      { table: "tags", id: "tag-done" },
      { table: "tags", id: "tag-foreign" },
    ])
    state.db = fake.db

    const result = await new DataMergeService().merge("user-me", {
      ...emptyData,
      tags: [tag("tag-done", "食品"), tag("tag-foreign", "エンタメ")],
    })

    expect(result.failedRecords).toEqual([])
    expect(result.failedCount).toBe(0)
  })
})
