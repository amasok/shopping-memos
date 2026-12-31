// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { getTableName, type SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import type { SyncPushOperation } from "@/shared/schemas/sync"

/**
 * SyncPushService の判定（#62 O4）を、DB なしで確かめるユニットテスト
 *
 * 実際の SQL の動きは sync-push.db.test.ts（実 DB）で確かめる。ここでは、行を ID で引く小さなメモリ上の DB を使い、
 * 状態の判定（applied / partial / duplicate / conflict / rejected）と LWW の分岐を確かめる
 */
const state = vi.hoisted(() => ({
  tables: new Map<string, Map<string, Record<string, unknown>>>(),
  members: new Set<string>(),
  tagsInScope: true,
  deleted: [] as Array<[string, string]>,
  throwRowNotFound: false,
  scoped: [] as unknown[][],
  /** DB の時計で見た、トランザクションが始まってからの時間 */
  elapsedMs: 0,
}))
const recordDelete = vi.hoisted(() => (entity: string) => async (id: string) => {
  if (state.throwRowNotFound) {
    const { RowNotFoundError } = await import("@/infrastructure/db/errors")
    throw new RowNotFoundError(entity)
  }
  state.deleted.push([entity, id])
})

vi.mock("@/infrastructure/db/drizzle/client", async () => {
  const dialect = new PgDialect()
  const table = (t: unknown) => {
    const name = getTableName(t as Parameters<typeof getTableName>[0])
    if (!state.tables.has(name)) state.tables.set(name, new Map())
    return state.tables.get(name)!
  }
  // WHERE の最初のパラメータを ID として扱う（このサービスのクエリはすべて ID で引く）
  const idOf = (where: SQL) => String(dialect.sqlToQuery(where).params[0])
  const excludesDeleted = (where: SQL) => dialect.sqlToQuery(where).sql.includes('"deleted_at" is null')

  const select = () => ({
    from: (t: unknown) => ({
      where: (where: SQL) => {
        // リストのアイテムをリストの ID で引くクエリ（複合操作）
        if (dialect.sqlToQuery(where).sql.includes('"list_items"."list_id" =')) {
          const listId = idOf(where)
          const found = [...table(t).values()].filter((r) => r.listId === listId && !r.deletedAt)
          return Object.assign(Promise.resolve(found), { for: () => Promise.resolve(found) })
        }
        const row = table(t).get(idOf(where))
        const rows = row && !(excludesDeleted(where) && row.deletedAt) ? [row] : []
        return Object.assign(Promise.resolve(rows), { for: () => Promise.resolve(rows) })
      },
    }),
  })
  const insert = (t: unknown) => ({
    values: (values: Record<string, unknown> | Record<string, unknown>[]) => {
      const list = Array.isArray(values) ? values : [values]
      const write = () => list.forEach((v) => v.id && table(t).set(String(v.id), { deletedAt: null, ...v }))
      return {
        onConflictDoNothing: () => ({
          returning: async () => {
            const id = String(list[0].id)
            if (table(t).has(id)) return []
            write()
            return [{ id }]
          },
        }),
        then: (resolve: (v: unknown) => unknown) => {
          write()
          return resolve(undefined)
        },
      }
    },
  })
  const update = (t: unknown) => ({
    set: (values: Record<string, unknown>) => ({
      where: async (where: SQL) => {
        // 複数の ID（IN）の更新は、パラメータのすべての ID に当てる
        for (const id of dialect.sqlToQuery(where).params.map(String)) {
          const row = table(t).get(id)
          if (row) Object.assign(row, values)
        }
      },
    }),
  })
  const tx = {
    select,
    insert,
    update,
    delete: () => ({ where: async () => undefined }),
    execute: async () => [{ now: new Date("2026-06-01T00:00:00.000Z"), elapsedMs: state.elapsedMs }],
  }
  return { db: { ...tx, transaction: async (cb: (t: unknown) => unknown) => cb(tx) } }
})

vi.mock("@/modules/e2ee/infrastructure/groupEncryptionState", async () => (await import("./helpers/encryptedGroups")).encryptedGroups)
vi.mock("@/infrastructure/db/ownership", () => ({
  canAccessScope: async (_tx: unknown, scope: { userId: string | null; groupId: string | null }, userId: string) =>
    scope.groupId ? state.members.has(`${scope.groupId}:${userId}`) : scope.userId === userId,
}))
// 完了・取り消しの I/O（shoppingCompletion）は実 DB のテスト（sync-push.db.test.ts）で確かめる。
// ここでは、規則（domain）の結果のどの計画を、どの時刻で適用に渡すかを記録する（#179）
vi.mock("@/modules/shopping/application/services/shoppingCompletion", () => ({
  readListEntries: async (_tx: unknown, listId: string) =>
    [...(state.tables.get("list_items")?.values() ?? [])]
      .filter((r) => r.listId === listId && !r.deletedAt)
      .map((r) => ({ id: r.id, checked: r.checked })),
  applyFinishPlanByIds: async (_tx: unknown, list: unknown, plan: unknown, itemIds: unknown, options: unknown) => {
    state.scoped.push(["finishByIds", list, plan, itemIds, options])
    return { purchasedItemIds: [], listUpdated: true }
  },
  applyRevertPlanByIds: async (_tx: unknown, list: unknown, plan: unknown, itemIds: unknown, options: unknown) => {
    state.scoped.push(["revertByIds", list, plan, itemIds, options])
    return { revertedItemIds: [], listRow: {} }
  },
}))
vi.mock("@/modules/catalog/application/services/ownership", () => ({
  areTagsInScope: async () => state.tagsInScope,
}))
vi.mock("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository", () => ({
  itemRepository: { delete: recordDelete("item") },
}))
vi.mock("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository", () => ({
  tagRepository: { delete: recordDelete("tag") },
}))
vi.mock("@/modules/shopping/infrastructure/repositories/DrizzleShoppingListRepository", () => ({
  shoppingListRepository: { delete: recordDelete("list"), removeItem: recordDelete("listItem") },
}))

import { SyncWriteTimedOutError } from "@/infrastructure/db/errors"
import { syncPushService, type GroupWriteGuard } from "../application/services/SyncPushService"
import { GROUP_VALUE } from "./helpers/encryptedGroups"

const SERVER = "2026-06-01T00:00:00.000Z"
const T1 = "2026-01-01T00:00:00.000Z"
const T2 = "2026-01-02T00:00:00.000Z"
const ME = "user-me"
const OTHER = "user-other"

const op = (over: Partial<SyncPushOperation> & Pick<SyncPushOperation, "entity" | "type">): SyncPushOperation => ({
  opId: crypto.randomUUID(),
  entityId: crypto.randomUUID(),
  clientTime: T1,
  ...over,
})
const push1 = async (operation: SyncPushOperation, userId = ME, version?: number) =>
  (await syncPushService.push(userId, [operation], version)).results[0]
const rows = (name: string) => {
  if (!state.tables.has(name)) state.tables.set(name, new Map())
  return state.tables.get(name)!
}
const putItem = (row: Record<string, unknown>): Record<string, unknown> => {
  const full: Record<string, unknown> = { userId: ME, groupId: null, deletedAt: null, fieldModifiedAt: {}, name: "牛乳", ...row }
  rows("items").set(String(row.id), full)
  return full
}

beforeEach(() => {
  // 鍵の組がない利用者は、消えていないかを users で確かめる（#360）
  state.tables = new Map([["users", new Map([ME, OTHER].map((id) => [id, { id }]))]])
  state.members = new Set()
  state.tagsInScope = true
  state.deleted = []
  state.throwRowNotFound = false
  state.scoped = []
  state.elapsedMs = 0
})

describe("SyncPushService: 時間の上限（pull がさかのぼる 60 秒の前提。#388）", () => {
  it("始まってから 45 秒を超えた操作は、確定せずに要求ごと失敗させ、残りの操作も当てない", async () => {
    const [slow, next] = ["食品", "日用品"].map((name) => op({ entity: "tag", type: "create", patch: { name } }))
    state.elapsedMs = 45_001
    await expect(syncPushService.push(ME, [slow, next])).rejects.toBeInstanceOf(SyncWriteTimedOutError)
    expect(rows("tags").has(next.entityId)).toBe(false)

    state.elapsedMs = 45_000
    expect(await push1(next)).toMatchObject({ status: "applied" })
  })
})

describe("SyncPushService: 冪等化と結果の記録", () => {
  it("serverTime を返し、操作を sync_operations に状態つきで記録する", async () => {
    const create = op({ entity: "tag", type: "create", patch: { name: "食品" } })
    const out = await syncPushService.push(ME, [create])
    expect(out).toEqual({ serverTime: SERVER, results: [{ opId: create.opId, status: "applied" }], e2eeGeneration: null })
    const log = rows("sync_operations").get(create.opId)!
    expect(log).toMatchObject({ userId: ME, entity: "tag", operation: "create" })
    expect(JSON.parse(String(log.payload))).toMatchObject({ status: "applied", patch: { name: "食品" } })
  })

  it("同じユーザーの opId の再送は duplicate、ほかのユーザーの opId は rejected", async () => {
    const create = op({ entity: "tag", type: "create", patch: { name: "x" } })
    await push1(create)
    expect(await push1(create)).toEqual({ opId: create.opId, status: "duplicate", reason: "applied" })
    expect(await push1(create, OTHER)).toMatchObject({ status: "rejected", reason: "op_conflict" })
  })

  it("rejected になった操作の再送は、duplicate の reason に最初の結果を返す（適用済みと取り違えない）", async () => {
    const update = op({ entity: "item", type: "update", patch: { name: "x" } })
    expect(await push1(update)).toMatchObject({ status: "rejected", reason: "not_found" })
    expect(await push1(update)).toEqual({ opId: update.opId, status: "duplicate", reason: "rejected:not_found" })
  })

  it("記録に結果がない（読めない）ときは reason なしの duplicate", async () => {
    const opId = crypto.randomUUID()
    rows("sync_operations").set(opId, { id: opId, userId: ME, payload: "not json" })
    expect(await push1(op({ opId, entity: "tag", type: "delete" }))).toEqual({ opId, status: "duplicate", reason: undefined })
  })

  it("リポジトリの RowNotFoundError は、その操作だけ rejected（not_found）にする", async () => {
    const item = putItem({ id: crypto.randomUUID() })
    state.throwRowNotFound = true
    const { results } = await syncPushService.push(ME, [
      op({ entity: "item", type: "delete", entityId: item.id as string }),
      op({ entity: "tag", type: "create", patch: { name: "続き" } }),
    ])
    expect(results.map((r) => [r.status, r.reason])).toEqual([
      ["rejected", "not_found"],
      ["applied", undefined],
    ])
  })
})

describe("SyncPushService: グループに書くときの確かめ（#428）", () => {
  const groupId = crypto.randomUUID()
  const refuse = vi.fn<GroupWriteGuard["refuse"]>()
  const pushGuarded = async (...operations: SyncPushOperation[]) =>
    (await syncPushService.push(ME, operations, 4, { groupId, refuse })).results.map(({ status, reason }) => [status, reason])
  const create = () => op({ entity: "tag", type: "create", patch: { name: GROUP_VALUE, groupId } })

  beforeEach(() => {
    state.members.add(`${groupId}:${ME}`)
    refuse.mockReset().mockResolvedValue(null)
  })

  it("操作ごとに確かめ、途中で断られるようになったら、その操作から書かない", async () => {
    const operations = [create(), create()]
    refuse.mockResolvedValueOnce(null).mockResolvedValueOnce("group_unavailable")
    expect(await pushGuarded(...operations)).toEqual([
      ["applied", undefined],
      ["rejected", "group_unavailable"],
    ])
    expect(refuse.mock.calls.map(([, checked]) => checked)).toEqual(operations)
    expect([...rows("tags").keys()]).toEqual([operations[0].entityId])
  })

  it("断った結果は記録に残り、後で許されても、同じ操作は書かない", async () => {
    const operation = create()
    refuse.mockResolvedValueOnce("group_delete_off")
    await pushGuarded(operation)
    expect(await pushGuarded(operation)).toEqual([["duplicate", "rejected:group_delete_off"]])
    // 記録のある操作は、確かめるまでもなく当てない
    expect(refuse).toHaveBeenCalledOnce()
    expect(rows("tags").size).toBe(0)
  })
})

describe("SyncPushService: 作成", () => {
  it("書き込んだすべてのフィールドの時刻を、操作の時刻（未来ならサーバー時刻）にする", async () => {
    const create = op({ entity: "item", type: "create", patch: { name: "卵", tagIds: [crypto.randomUUID()] }, clientTime: "2999-01-01T00:00:00.000Z" })
    expect(await push1(create)).toMatchObject({ status: "applied" })
    const row = rows("items").get(create.entityId)!
    expect(row).toMatchObject({ name: "卵", quantity: 1, userId: ME, groupId: null })
    expect(row.fieldModifiedAt).toEqual({ name: SERVER, quantity: SERVER, memo: SERVER, tagIds: SERVER, purchasedAt: SERVER })
  })

  it("不正なパッチ・スコープ外のタグ・所属外のグループは rejected", async () => {
    expect(await push1(op({ entity: "item", type: "create", patch: { name: "" } }))).toMatchObject({ reason: "invalid_patch" })
    expect(await push1(op({ entity: "list", type: "create", patch: { name: "x", groupId: crypto.randomUUID() } }))).toMatchObject({
      reason: "forbidden",
    })
    state.tagsInScope = false
    expect(await push1(op({ entity: "item", type: "create", patch: { name: "x", tagIds: [crypto.randomUUID()] } }))).toMatchObject({
      reason: "invalid_reference",
    })
  })

  it("所属しているグループのタグ・リストを作れる", async () => {
    const group = crypto.randomUUID()
    state.members.add(`${group}:${ME}`)
    const tag = op({ entity: "tag", type: "create", patch: { name: GROUP_VALUE, groupId: group } })
    const list = op({ entity: "list", type: "create", patch: { name: GROUP_VALUE, groupId: group } })
    expect((await syncPushService.push(ME, [tag, list], 4)).results.map((r) => r.status)).toEqual(["applied", "applied"])
    expect(rows("shopping_lists").get(list.entityId)).toMatchObject({ groupId: group, status: "in_progress" })
  })

  it("移行がまだの人がグループに送った平文は断り、続く更新も含めて、操作の記録に中身を残さない（#438）", async () => {
    const groupId = crypto.randomUUID()
    state.members.add(`${groupId}:${ME}`)
    const create = op({ entity: "item", type: "create", patch: { name: "平文の牛乳", groupId } })
    // 作成を断られた行への更新は、どのグループのものか分からない
    const update = op({ entity: "item", type: "update", entityId: create.entityId, patch: { name: "平文の豆乳" } })
    expect((await syncPushService.push(ME, [create, update], 4)).results).toMatchObject([
      { status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" },
      { status: "rejected", reason: "not_found" },
    ])
    expect(rows("items").size).toBe(0)
    expect(rows("sync_operations").size).toBe(2)
    expect(JSON.stringify([...rows("sync_operations").values()])).not.toContain("平文の")
  })

  it("グループの行に当てた操作の中身も、操作の記録に残さない（#438）", async () => {
    const groupId = crypto.randomUUID()
    state.members.add(`${groupId}:${ME}`)
    const create = op({ entity: "tag", type: "create", patch: { name: GROUP_VALUE, groupId } })
    expect((await syncPushService.push(ME, [create], 4)).results).toMatchObject([{ status: "applied" }])
    const { payload } = rows("sync_operations").get(create.opId)!
    expect(JSON.parse(String(payload))).toEqual({ clientTime: T1, status: "applied" })
  })

  it("リストのアイテムは、使える進行中のリストにだけ、リストのグループで作る", async () => {
    const listId = crypto.randomUUID()
    const group = crypto.randomUUID()
    state.members.add(`${group}:${ME}`)
    rows("shopping_lists").set(listId, { id: listId, userId: OTHER, groupId: group, status: "in_progress", deletedAt: null })
    const li = op({ entity: "listItem", type: "create", patch: { listId, name: GROUP_VALUE } })
    expect(await push1(li, ME, 4)).toMatchObject({ status: "applied" })
    expect(rows("list_items").get(li.entityId)).toMatchObject({ groupId: group, userId: ME, listId })

    expect(await push1(op({ entity: "listItem", type: "create", patch: { listId, name: "x" } }), OTHER)).toMatchObject({
      reason: "invalid_reference",
    })
    expect(await push1(op({ entity: "listItem", type: "create", patch: { listId: crypto.randomUUID(), name: "x" } }))).toMatchObject({
      reason: "invalid_reference",
    })
    state.tagsInScope = false
    const tagged = op({ entity: "listItem", type: "create", patch: { listId, name: GROUP_VALUE, tagIds: [crypto.randomUUID()] } })
    expect(await push1(tagged, ME, 4)).toMatchObject({
      reason: "invalid_reference",
    })
    rows("shopping_lists").get(listId)!.status = "completed"
    expect(await push1(op({ entity: "listItem", type: "create", patch: { listId, name: GROUP_VALUE } }), ME, 4)).toMatchObject({
      reason: "list_completed",
    })
  })

  it("同じ ID の行: 自分のものなら更新として扱い、他人のものなら rejected、削除済みなら conflict", async () => {
    const mine = putItem({ id: crypto.randomUUID(), fieldModifiedAt: { name: T1 } })
    expect(await push1(op({ entity: "item", type: "create", entityId: mine.id as string, patch: { name: "豆乳" }, clientTime: T2 }))).toMatchObject({
      status: "applied",
    })
    expect(mine.name).toBe("豆乳")

    const foreign = putItem({ id: crypto.randomUUID(), userId: OTHER })
    const result = await push1(op({ entity: "item", type: "create", entityId: foreign.id as string, patch: { name: "x" } }))
    expect(result).toMatchObject({ status: "rejected", reason: "id_conflict" })
    expect(result.serverRow).toBeUndefined()

    const gone = putItem({ id: crypto.randomUUID(), deletedAt: new Date() })
    expect(await push1(op({ entity: "item", type: "create", entityId: gone.id as string, patch: { name: "x" } }))).toMatchObject({
      status: "conflict",
      reason: "deleted",
    })
  })
})

describe("SyncPushService: 更新（フィールド単位の LWW）", () => {
  it("purchasedAt の値も、未来ならサーバー時刻に丸める", async () => {
    const row = putItem({ id: crypto.randomUUID() })
    await push1(op({ entity: "item", type: "update", entityId: row.id as string, patch: { purchasedAt: "2999-01-01T00:00:00.000Z" } }))
    expect(row.purchasedAt).toEqual(new Date(SERVER))
    await push1(op({ entity: "item", type: "update", entityId: row.id as string, patch: { purchasedAt: null }, clientTime: T2 }))
    expect(row.purchasedAt).toBeNull()
    const create = op({ entity: "item", type: "create", patch: { name: "x", purchasedAt: "2999-01-01T00:00:00.000Z" } })
    await push1(create)
    expect(rows("items").get(create.entityId)!.purchasedAt).toEqual(new Date(SERVER))
  })

  it("キーがないフィールドは常に適用し、時刻を記録する", async () => {
    const row = putItem({ id: crypto.randomUUID() })
    expect(await push1(op({ entity: "item", type: "update", entityId: row.id as string, patch: { memo: "m", purchasedAt: T1 } }))).toMatchObject({
      status: "applied",
    })
    expect(row).toMatchObject({ memo: "m", purchasedAt: new Date(T1), fieldModifiedAt: { memo: T1, purchasedAt: T1 } })
  })

  it("古いフィールドだけを捨てて partial にし、serverRow（アイテムは tagIds つき）を返す", async () => {
    const row = putItem({ id: crypto.randomUUID(), fieldModifiedAt: { name: T2 } })
    const result = await push1(
      op({ entity: "item", type: "update", entityId: row.id as string, patch: { name: "古い", quantity: 3 }, fieldTimes: { name: T1 }, clientTime: T2 })
    )
    expect(result.status).toBe("partial")
    expect(result.serverRow).toMatchObject({ name: "牛乳", quantity: 3, tagIds: [] })
    expect(row.fieldModifiedAt).toEqual({ name: T2, quantity: T2 })
  })

  it("すべてのフィールドが古ければ何も書かず partial", async () => {
    const row = putItem({ id: crypto.randomUUID(), fieldModifiedAt: { name: T2 } })
    const result = await push1(op({ entity: "item", type: "update", entityId: row.id as string, patch: { name: "古い" }, clientTime: T1 }))
    expect(result.status).toBe("partial")
    expect(row.name).toBe("牛乳")
  })

  it("存在しない行・他人の行は rejected（not_found）、削除済みは conflict、不正なパッチは rejected", async () => {
    expect(await push1(op({ entity: "item", type: "update", patch: { name: "x" } }))).toMatchObject({ reason: "not_found" })
    const foreign = putItem({ id: crypto.randomUUID(), userId: OTHER })
    expect(await push1(op({ entity: "item", type: "update", entityId: foreign.id as string, patch: { name: "x" } }))).toMatchObject({
      reason: "not_found",
    })
    const gone = putItem({ id: crypto.randomUUID(), deletedAt: new Date() })
    expect(await push1(op({ entity: "item", type: "update", entityId: gone.id as string, patch: { name: "x" } }))).toMatchObject({
      status: "conflict",
    })
    const mine = putItem({ id: crypto.randomUUID() })
    expect(await push1(op({ entity: "item", type: "update", entityId: mine.id as string, patch: { groupId: null } }))).toMatchObject({
      reason: "invalid_patch",
    })
  })

  it("アイテムのタグはスコープ内のものだけ", async () => {
    const row = putItem({ id: crypto.randomUUID() })
    state.tagsInScope = false
    expect(await push1(op({ entity: "item", type: "update", entityId: row.id as string, patch: { tagIds: [crypto.randomUUID()] } }))).toMatchObject({
      reason: "invalid_reference",
    })
    state.tagsInScope = true
    expect(await push1(op({ entity: "item", type: "update", entityId: row.id as string, patch: { tagIds: [] } }))).toMatchObject({
      status: "applied",
    })
  })

  it("リストのアイテムのチェックは、親のリストで判定し、完了したリストでは rejected", async () => {
    const listId = crypto.randomUUID()
    rows("shopping_lists").set(listId, { id: listId, userId: ME, groupId: null, status: "in_progress", deletedAt: null })
    const liId = crypto.randomUUID()
    rows("list_items").set(liId, { id: liId, listId, userId: null, groupId: null, deletedAt: null, fieldModifiedAt: {}, checked: false })
    expect(await push1(op({ entity: "listItem", type: "update", entityId: liId, patch: { checked: true } }))).toMatchObject({
      status: "applied",
    })
    expect(rows("list_items").get(liId)!.checked).toBe(true)
    expect(await push1(op({ entity: "listItem", type: "update", entityId: liId, patch: { checked: false } }), OTHER)).toMatchObject({
      reason: "not_found",
    })
    rows("shopping_lists").get(listId)!.status = "completed"
    expect(await push1(op({ entity: "listItem", type: "update", entityId: liId, patch: { checked: false } }))).toMatchObject({
      reason: "list_completed",
    })
  })
})

describe("SyncPushService: 親のリストが削除済みのリストのアイテム", () => {
  it("削除済みと同じに扱う（update は conflict、delete は何もせず applied）", async () => {
    const listId = crypto.randomUUID()
    rows("shopping_lists").set(listId, { id: listId, userId: ME, groupId: null, status: "in_progress", deletedAt: new Date() })
    const liId = crypto.randomUUID()
    rows("list_items").set(liId, { id: liId, listId, deletedAt: null, fieldModifiedAt: {}, checked: false })
    expect(await push1(op({ entity: "listItem", type: "update", entityId: liId, patch: { checked: true } }))).toMatchObject({
      status: "conflict",
      reason: "deleted",
    })
    expect(await push1(op({ entity: "listItem", type: "delete", entityId: liId }))).toMatchObject({ status: "applied" })
    expect(state.deleted).toEqual([])
    expect(rows("list_items").get(liId)!.checked).toBe(false)
  })
})

describe("SyncPushService: 削除", () => {
  it("エンティティごとのリポジトリで論理削除し、削除済みなら何もせず applied", async () => {
    const item = putItem({ id: crypto.randomUUID() })
    const tagId = crypto.randomUUID()
    rows("tags").set(tagId, { id: tagId, userId: ME, groupId: null, deletedAt: null })
    const listId = crypto.randomUUID()
    rows("shopping_lists").set(listId, { id: listId, userId: ME, groupId: null, status: "in_progress", deletedAt: null })
    const liId = crypto.randomUUID()
    rows("list_items").set(liId, { id: liId, listId, deletedAt: null })
    const gone = putItem({ id: crypto.randomUUID(), deletedAt: new Date() })

    const { results } = await syncPushService.push(ME, [
      op({ entity: "item", type: "delete", entityId: item.id as string }),
      op({ entity: "tag", type: "delete", entityId: tagId }),
      op({ entity: "listItem", type: "delete", entityId: liId }),
      op({ entity: "list", type: "delete", entityId: listId }),
      op({ entity: "item", type: "delete", entityId: gone.id as string }),
    ])
    expect(results.map((r) => r.status)).toEqual(["applied", "applied", "applied", "applied", "applied"])
    expect(state.deleted).toEqual([
      ["item", item.id],
      ["tag", tagId],
      ["listItem", liId],
      ["list", listId],
    ])
  })

  it("存在しない行・他人の行は rejected、完了したリストのアイテムは消さない", async () => {
    expect(await push1(op({ entity: "item", type: "delete" }))).toMatchObject({ reason: "not_found" })
    const foreign = putItem({ id: crypto.randomUUID(), userId: OTHER })
    expect(await push1(op({ entity: "item", type: "delete", entityId: foreign.id as string }))).toMatchObject({ reason: "not_found" })

    const listId = crypto.randomUUID()
    rows("shopping_lists").set(listId, { id: listId, userId: ME, groupId: null, status: "completed", deletedAt: null })
    const liId = crypto.randomUUID()
    rows("list_items").set(liId, { id: liId, listId, deletedAt: null })
    expect(await push1(op({ entity: "listItem", type: "delete", entityId: liId }))).toMatchObject({ reason: "list_completed" })
    expect(state.deleted).toEqual([])
  })
})

describe("SyncPushService: 複合操作（#62 O4b）", () => {
  const putList = (row: Record<string, unknown>) => {
    const full: Record<string, unknown> = {
      userId: ME, groupId: null, status: "in_progress", purchasedAt: null, deletedAt: null, fieldModifiedAt: {}, ...row,
    }
    rows("shopping_lists").set(String(row.id), full)
    return full
  }
  const putListItem = (listId: string, name: string, checked: boolean) => {
    const id = crypto.randomUUID()
    rows("list_items").set(id, { id, listId, name, checked, deletedAt: null })
    return rows("list_items").get(id)!
  }

  it("完了: 未チェックの ID・完了の状態の計画を、操作の時刻で適用に渡す", async () => {
    const list = putList({ id: crypto.randomUUID() })
    const milk = putListItem(list.id as string, "牛乳", true)
    const egg = putListItem(list.id as string, "卵", false)
    const result = await push1(op({ entity: "list", type: "finishShopping", entityId: list.id as string, patch: { location: "店", itemIds: [], checkedEntryIds: [milk.id] }, clientTime: T2 }))
    expect(result).toMatchObject({ status: "applied" })
    expect(state.scoped).toEqual([
      [
        "finishByIds",
        { id: list.id, userId: ME, groupId: null, status: "in_progress", purchasedAt: null },
        {
          ok: true,
          removeEntryIds: [egg.id],
          listState: { status: "completed", completedAt: new Date(T2), purchasedAt: new Date(T2), location: "店" },
        },
        [],
        { opTime: T2 },
      ],
    ])
  })

  it("同期で届いたチェック 0 件の完了は conflict にする（179b）", async () => {
    const list = putList({ id: crypto.randomUUID() })
    putListItem(list.id as string, "牛乳", false)
    expect(await push1(op({ entity: "list", type: "finishShopping", entityId: list.id as string, patch: { itemIds: [], checkedEntryIds: [] }, clientTime: T2 }))).toMatchObject({
      status: "conflict",
      reason: "no_checked_items",
      serverRow: { id: list.id },
    })
    expect(list.status).toBe("in_progress")
    expect(state.scoped).toEqual([])
  })

  it("取り消し: 進行中の状態の計画を、操作の時刻で適用に渡す", async () => {
    const list = putList({ id: crypto.randomUUID(), status: "completed", purchasedAt: new Date(T1), fieldModifiedAt: { status: T1, name: T1 } })
    putListItem(list.id as string, "牛乳", true)
    expect(await push1(op({ entity: "list", type: "revertHistory", entityId: list.id as string, patch: { itemIds: [] }, clientTime: T2 }))).toMatchObject({
      status: "applied",
    })
    expect(state.scoped).toEqual([
      [
        "revertByIds",
        { id: list.id, userId: ME, groupId: null, status: "completed", purchasedAt: new Date(T1) },
        {
          ok: true,
          listState: { status: "in_progress", completedAt: null, purchasedAt: null, location: null },
        },
        [],
        { opTime: T2 },
      ],
    ])
  })

  it("取り消しの stale: 購入日時が入っているリストで、状態が操作の時刻より新しければ conflict", async () => {
    const list = putList({ id: crypto.randomUUID(), status: "completed", purchasedAt: new Date(T1), fieldModifiedAt: { status: T2 } })
    expect(await push1(op({ entity: "list", type: "revertHistory", entityId: list.id as string, patch: { itemIds: [] }, clientTime: T1 }))).toMatchObject({
      status: "conflict",
      reason: "stale",
    })
    expect(state.scoped).toEqual([])
  })

  it("完了済みの完了・未完了の取り消し・新しい状態がある古い操作は conflict", async () => {
    const done = putList({ id: crypto.randomUUID(), status: "completed", purchasedAt: new Date(T1) })
    expect(await push1(op({ entity: "list", type: "finishShopping", entityId: done.id as string, patch: { itemIds: [], checkedEntryIds: [] } }))).toMatchObject({
      status: "conflict",
      reason: "already_completed",
    })
    const open = putList({ id: crypto.randomUUID() })
    expect(await push1(op({ entity: "list", type: "revertHistory", entityId: open.id as string, patch: { itemIds: [] } }))).toMatchObject({
      status: "conflict",
      reason: "not_completed",
    })
    const reverted = putList({ id: crypto.randomUUID(), fieldModifiedAt: { status: T2 } })
    putListItem(reverted.id as string, "牛乳", true)
    const late = await push1(op({ entity: "list", type: "finishShopping", entityId: reverted.id as string, patch: { itemIds: [], checkedEntryIds: [] }, clientTime: T1 }))
    expect(late).toMatchObject({ status: "conflict", reason: "stale", serverRow: { id: reverted.id } })
    expect(reverted.status).toBe("in_progress")
    expect(state.scoped).toEqual([])
  })

  it("リスト以外・不正なパッチ・使えないリスト・削除済みのリストには適用しない", async () => {
    const item = putItem({ id: crypto.randomUUID() })
    expect(await push1(op({ entity: "item", type: "finishShopping", entityId: item.id as string, patch: { itemIds: [], checkedEntryIds: [] } }))).toMatchObject({ reason: "invalid_patch" })
    const list = putList({ id: crypto.randomUUID() })
    expect(await push1(op({ entity: "list", type: "revertHistory", entityId: list.id as string, patch: { x: 1 } }))).toMatchObject({
      reason: "invalid_patch",
    })
    expect(await push1(op({ entity: "list", type: "finishShopping", entityId: list.id as string, patch: { itemIds: [], checkedEntryIds: [] } }), OTHER)).toMatchObject({
      reason: "not_found",
    })
    const gone = putList({ id: crypto.randomUUID(), deletedAt: new Date() })
    expect(await push1(op({ entity: "list", type: "finishShopping", entityId: gone.id as string, patch: { itemIds: [], checkedEntryIds: [] } }))).toMatchObject({
      status: "conflict",
      reason: "deleted",
    })
  })
})

describe("SyncPushService: 複合操作の itemIds・checkedEntryIds（#298）", () => {
  const A = "00000000-0000-4000-8000-00000000000a"
  const B = "00000000-0000-4000-8000-00000000000b"
  const putList = (row: Record<string, unknown>) => {
    const full: Record<string, unknown> = {
      userId: ME, groupId: null, status: "in_progress", purchasedAt: null, deletedAt: null, fieldModifiedAt: {}, ...row,
    }
    rows("shopping_lists").set(String(row.id), full)
    return full
  }
  const putListItem = (listId: string, name: string, checked: boolean) => {
    const id = crypto.randomUUID()
    rows("list_items").set(id, { id, listId, name, checked, deletedAt: null })
    return rows("list_items").get(id)!
  }
  const finish = (listId: string, patch: Record<string, unknown>) =>
    op({ entity: "list", type: "finishShopping", entityId: listId, patch, clientTime: T2 })

  it("完了は、計画と itemIds を ID で当てる手順に渡す", async () => {
    const list = putList({ id: crypto.randomUUID() })
    const milk = putListItem(list.id as string, "牛乳", true)
    const egg = putListItem(list.id as string, "卵", false)
    const result = await push1(finish(list.id as string, { location: "店", itemIds: [A, B, A], checkedEntryIds: [milk.id] }))
    expect(result).toMatchObject({ status: "applied" })
    expect(state.scoped).toEqual([
      [
        "finishByIds",
        { id: list.id, userId: ME, groupId: null, status: "in_progress", purchasedAt: null },
        expect.objectContaining({ ok: true, removeEntryIds: [egg.id] }),
        [A, B],
        { opTime: T2 },
      ],
    ])
  })

  it("取り消しは、計画と itemIds を ID で当てる手順に渡す", async () => {
    const list = putList({ id: crypto.randomUUID(), status: "completed", purchasedAt: new Date(T1), fieldModifiedAt: { status: T1 } })
    putListItem(list.id as string, "牛乳", true)
    const revert = op({ entity: "list", type: "revertHistory", entityId: list.id as string, patch: { itemIds: [A] }, clientTime: T2 })
    expect(await push1(revert)).toMatchObject({ status: "applied" })
    expect(state.scoped).toEqual([["revertByIds", expect.objectContaining({ id: list.id }), expect.objectContaining({ ok: true }), [A], { opTime: T2 }]])
  })

  it("itemIds のない完了・取り消しは rejected（invalid_patch）で、何も当てない", async () => {
    const list = putList({ id: crypto.randomUUID() })
    const milk = putListItem(list.id as string, "牛乳", true)
    expect(await push1(finish(list.id as string, { checkedEntryIds: [milk.id] }))).toMatchObject({
      status: "rejected",
      reason: "invalid_patch",
    })
    const done = putList({ id: crypto.randomUUID(), status: "completed", purchasedAt: new Date(T1) })
    const revert = op({ entity: "list", type: "revertHistory", entityId: done.id as string, clientTime: T2 })
    expect(await push1(revert)).toMatchObject({ status: "rejected", reason: "invalid_patch" })
    expect(state.scoped).toEqual([])
  })

  it("patch の形は、リストの有無より先に確かめる（使えないリストでも invalid_patch）", async () => {
    const list = putList({ id: crypto.randomUUID() })
    expect(await push1(finish(list.id as string, {}), OTHER)).toMatchObject({ reason: "invalid_patch" })
    expect(await push1(finish(list.id as string, { itemIds: [], checkedEntryIds: [] }), OTHER)).toMatchObject({
      reason: "not_found",
    })
  })

  it("checkedEntryIds がサーバーのチェック済みの集まりと違えば conflict（stale）で、何も当てない", async () => {
    const list = putList({ id: crypto.randomUUID() })
    const milk = putListItem(list.id as string, "牛乳", true)
    const egg = putListItem(list.id as string, "卵", false)
    // 端末 1 は卵もチェックしていた（端末 2 が先に外した）
    const more = await push1(finish(list.id as string, { itemIds: [A], checkedEntryIds: [milk.id, egg.id] }))
    expect(more).toMatchObject({ status: "conflict", reason: "stale", serverRow: { id: list.id } })
    // 端末 1 は牛乳しかチェックしていなかった（端末 2 が卵をチェックした）
    egg.checked = true
    const fewer = await push1(finish(list.id as string, { itemIds: [A], checkedEntryIds: [milk.id] }))
    expect(fewer).toMatchObject({ status: "conflict", reason: "stale" })
    expect(list.status).toBe("in_progress")
    expect(state.scoped).toEqual([])
  })

  it("checkedEntryIds の比べ方は、順番と重なりを問わない", async () => {
    const list = putList({ id: crypto.randomUUID() })
    const milk = putListItem(list.id as string, "牛乳", true)
    const egg = putListItem(list.id as string, "卵", true)
    const result = await push1(finish(list.id as string, { itemIds: [A], checkedEntryIds: [egg.id, milk.id, egg.id] }))
    expect(result).toMatchObject({ status: "applied" })
  })

  it("リストの状態の確かめ（完了済み・古い操作）は、checkedEntryIds の比較より先に効く", async () => {
    const done = putList({ id: crypto.randomUUID(), status: "completed", purchasedAt: new Date(T1) })
    expect(await push1(finish(done.id as string, { itemIds: [A], checkedEntryIds: [B] }))).toMatchObject({
      status: "conflict",
      reason: "already_completed",
    })
    const newer = putList({ id: crypto.randomUUID(), fieldModifiedAt: { status: "2026-01-03T00:00:00.000Z" } })
    putListItem(newer.id as string, "牛乳", true)
    expect(await push1(finish(newer.id as string, { itemIds: [A], checkedEntryIds: [B] }))).toMatchObject({
      status: "conflict",
      reason: "stale",
    })
    expect(state.scoped).toEqual([])
  })
})
