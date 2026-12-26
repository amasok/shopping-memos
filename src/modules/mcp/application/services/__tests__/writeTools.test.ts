// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { decryptValue, encryptValue, type McpRequestKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import type { SyncPushOperation, SyncPushOutput } from "@/shared/schemas/sync"
import { newRequestKey, newValueKey } from "@/test/valueKey"
import type { McpTargetItem, McpTargetQuery, McpTargets } from "../../../domain/repositories/McpTargetReader"
import { createAddItemsTool } from "../addItemsTool"
import { createShoppingListTool } from "../createShoppingListTool"
import { createDeleteItemsTool } from "../deleteItemsTool"
import type { McpTool } from "../tool"
import { createUpdateItemTool } from "../updateItemTool"
import type { McpWriteDeps, McpWriteNote } from "../writeRequest"

/** 書く道具（#304 の段階 2）の、確かめ・呼び直し・結果のまとめ。DB まで通すのは mcp-write.db.test.ts */
const NOW = new Date("2026-12-26T00:00:00.123Z")
const REQUEST = "request-1"
const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`
const UNKNOWN_TAG = id(999)

let key: ValueKey
let requestKey: McpRequestKey
let generation: number
let migrated: boolean
let items: McpTargetItem[]
let tagIds: string[]
let activeEntries: McpTargets["activeEntries"]
/** sync_operations の代わり。操作の ID → 最初の結果 */
let records: Map<string, string | undefined>
/** 1 つの操作の結果を決める。投げると、その操作から先は書かれない */
let decide: (op: SyncPushOperation) => string
let written: SyncPushOperation[]

const readTargets = vi.fn(
  async (_userId: string, query: McpTargetQuery): Promise<McpTargets> => ({
    generation,
    migrated,
    now: NOW,
    group: null,
    items: items.filter((item) => query.itemIds.includes(item.id)),
    tagIds: tagIds.filter((tagId) => query.tagIds.includes(tagId)),
    activeEntries: query.includeActiveEntries ? activeEntries : [],
  })
)
const push = vi.fn<(userId: string, ops: SyncPushOperation[], version?: number) => Promise<SyncPushOutput>>(async (_userId, ops) => {
  const results: { opId: string; status: string; reason?: string }[] = []
  for (const op of ops) {
    if (records.has(op.opId)) {
      results.push({ opId: op.opId, status: "duplicate", reason: records.get(op.opId) })
      continue
    }
    const result = decide(op)
    records.set(op.opId, result)
    if (["applied", "partial"].includes(result)) written.push(op)
    const [status, reason] = result.split(":")
    results.push({ opId: op.opId, status, ...(reason && { reason }) })
  }
  return { results, serverTime: NOW.toISOString() } as unknown as SyncPushOutput
})
const recordedResults = vi.fn(
  async (_userId: string, opIds: readonly string[]) => new Map([...records].filter(([opId]) => opIds.includes(opId)))
)
const noteWrite = vi.fn<McpWriteDeps["noteWrite"]>(async () => null)
/** 残したお知らせと、だれの分か */
const noted = () => noteWrite.mock.calls.map(([by, note]) => [by.userId, note])
/** 個人の商品に書くときは使わない。グループに書くときは groupWriteTools.test.ts */
const guardGroup = () => {
  throw new Error("個人の商品には要らない")
}
const deps = { reader: { readTargets }, writer: { push, recordedResults }, guardGroup, noteWrite }
const addItems = createAddItemsTool(deps)
const updateItem = createUpdateItemTool(deps)
const createList = createShoppingListTool(deps)
const deleteItems = createDeleteItemsTool(deps)

const opened = vi.fn()
const call = (tool: McpTool, input: unknown) =>
  tool.run(input, {
    userId: "me",
    tokenId: "token",
    keyGeneration: 1,
    withDataKey: async (work) => {
      opened()
      return work(key, requestKey)
    },
  })
async function data(tool: McpTool, input: unknown) {
  const result = await call(tool, input)
  if (!result.ok) throw new Error(result.code)
  return result.data
}
const open = (cell: E2eeCell, value: unknown) => decryptValue(key, cell, value as string)

async function item(n: number, name: string, extra: Partial<McpTargetItem> = {}): Promise<McpTargetItem> {
  return {
    id: id(n),
    name: await encryptValue(key, { table: "items", column: "name", rowId: id(n) }, name),
    quantity: n,
    memo: null,
    tagIds: [],
    ...extra,
  }
}

beforeEach(async () => {
  vi.clearAllMocks()
  key = await newValueKey()
  requestKey = await newRequestKey()
  generation = 1
  migrated = true
  tagIds = [id(500)]
  activeEntries = []
  records = new Map()
  written = []
  decide = () => "applied"
  items = [
    await item(1, "卵", { tagIds: [id(500)] }),
    await item(2, "牛乳", { memo: await encryptValue(key, { table: "items", column: "memo", rowId: id(2) }, "低脂肪") }),
    await item(3, "豆乳"),
  ]
})

describe("書く道具の共通の決まり", () => {
  const calls: [string, McpTool, Record<string, unknown>][] = [
    ["add_items", addItems, { request_id: REQUEST, items: [{ name: "バナナ" }] }],
    ["update_item", updateItem, { request_id: REQUEST, id: id(1), quantity: 5 }],
    ["create_shopping_list", createList, { request_id: REQUEST, name: "西友", item_ids: [id(1)] }],
    ["delete_items", deleteItems, { request_id: REQUEST, items: [{ id: id(1), name: "卵" }] }],
  ]

  it.each(calls)("%s: 追加と変更か、削除の許可が要り、読むだけでないと印を付ける", (_, tool) => {
    expect(tool.scope).toBe(tool === deleteItems ? "delete" : "write")
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true, openWorldHint: false })
    expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false })
    expect(tool.description).toContain("同じ request_id")
  })

  it.each(calls)("%s: 平文が混じっている間と、鍵が作り直された後は、鍵を開かずに断る", async (_, tool, input) => {
    migrated = false
    expect(await call(tool, input)).toMatchObject({ ok: false, code: "migration_incomplete" })
    migrated = true
    generation = 2
    expect(await call(tool, input)).toMatchObject({ ok: false, code: "key_changed" })
    expect(opened).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it.each(calls)("%s: request_id がないか、短すぎ・長すぎなら断る", async (_, tool, input) => {
    for (const request_id of [undefined, "1234567", "x".repeat(65), 12345678]) {
      const result = await call(tool, { ...input, request_id })
      expect(result).toMatchObject({ ok: false, code: "invalid_input", message: expect.stringContaining("request_id") })
    }
    expect(readTargets).not.toHaveBeenCalled()
  })

  it.each(calls)("%s: 端末と同じ版の形で、DB の時刻で書く", async (_, tool, input) => {
    await data(tool, input)
    for (const [userId, ops, version] of push.mock.calls) {
      expect([userId, version]).toEqual(["me", 4])
      for (const op of ops) expect(op.clientTime).toBe(NOW.toISOString())
    }
  })

  it.each(calls)("%s: 同じ要求の呼び直しは、同じ ID を返し、二重に書かない", async (_, tool, input) => {
    const first = await data(tool, input)
    const count = written.length
    const second = await data(tool, input)
    expect(written).toHaveLength(count)
    expect({ ...first, previous: undefined }).toEqual({ ...second, previous: undefined })
  })

  it.each(calls)("%s: 先に来た同じ要求がまだ記録に見えなくても、二重に書かない", async (_, tool, input) => {
    await data(tool, input)
    const count = written.length
    recordedResults.mockResolvedValueOnce(new Map())
    expect(await call(tool, input)).toMatchObject({ ok: true })
    expect(written).toHaveLength(count)
  })

  it.each(calls)("%s: 断られた要求は、呼び直しても済みと返さない", async (_, tool, input) => {
    decide = () => "rejected:encryption_required"
    const first = await call(tool, input)
    const guide = new Map([
      [createList, "入れたい商品の全部を、新しい request_id"],
      [deleteItems, "まだ残っている商品だけを、新しい request_id"],
    ]).get(tool)
    expect(first).toMatchObject({
      ok: false,
      code: "rejected",
      message: expect.stringContaining(guide ?? "書けなかったものだけを、新しい request_id"),
    })
    expect(JSON.stringify(first)).toContain("encryption_required")
    decide = () => "applied"
    expect(await call(tool, input)).toMatchObject({ ok: false, code: "rejected" })
    expect(written).toEqual([])
  })

  it.each(calls)("%s: 読めない記録も、済みと返さない", async (_, tool, input) => {
    await data(tool, input)
    for (const opId of records.keys()) records.set(opId, undefined)
    expect(await call(tool, input)).toMatchObject({ ok: false, code: "rejected" })
  })

  it.each(calls)("%s: 書く途中のエラーは「途中」と返し、同じ request_id で続きから書ける", async (_, tool, input) => {
    const error = new Error("牛乳")
    decide = () => {
      throw error
    }
    const first = await call(tool, input)
    expect(first).toMatchObject({ ok: false, code: "interrupted", cause: error })
    expect(first).toHaveProperty("message", expect.stringContaining("同じ request_id"))
    decide = () => "applied"
    expect(await call(tool, input)).toMatchObject({ ok: true })
  })

  it.each(calls)("%s: 途中で止まった後に記録も読めなければ、書けたと言わない", async (_, tool, input) => {
    push.mockRejectedValueOnce(new Error("push"))
    recordedResults.mockResolvedValueOnce(new Map()).mockRejectedValueOnce(new Error("records"))
    expect(await call(tool, input)).toMatchObject({ ok: false, code: "interrupted", cause: { message: "push" } })
  })

  describe("お知らせ（#433）", () => {
    const kinds = new Map<McpTool, McpWriteNote["kind"]>([
      [addItems, "mcp_items_added"],
      [updateItem, "mcp_items_updated"],
      [createList, "mcp_list_created"],
      [deleteItems, "mcp_items_deleted"],
    ])

    // Scenario: 操作の種類ごとに別の行になる / 呼び直しで件数は増えない
    it.each(calls)("%s: 書く前に種類と件数を 1 度だけ残し、済んだ要求の呼び直しでは残さない", async (_, tool, input) => {
      push.mockImplementationOnce(async (...args) => {
        expect(noteWrite).toHaveBeenCalledTimes(1)
        return push.getMockImplementation()!(...args)
      })
      await data(tool, input)
      await data(tool, input)
      expect(noted()).toEqual([["me", { kind: kinds.get(tool), itemCount: 1 }]])
    })

    // Scenario: 残せなければ書かない
    it.each(calls)("%s: 残せなければ何も書かず、同じ request_id でやり直せる", async (_, tool, input) => {
      const error = new Error("牛乳")
      noteWrite.mockRejectedValueOnce(error)
      expect(await call(tool, input)).toMatchObject({
        ok: false,
        code: "interrupted",
        cause: error,
        message: expect.stringContaining("同じ request_id"),
      })
      expect(push).not.toHaveBeenCalled()
      expect(await call(tool, input)).toMatchObject({ ok: true })
    })

    // Scenario: 見ただけと断られた入力では残らない
    it("使えない商品・タグを選んだ要求では残さない", async () => {
      for (const [tool, input] of [
        [addItems, { items: [{ name: "x", tag_ids: [UNKNOWN_TAG] }] }],
        [updateItem, { id: id(100), quantity: 5 }],
        [createList, { name: "西友", item_ids: [id(1), id(100)] }],
      ] as const) {
        expect(await call(tool, { request_id: REQUEST, ...input })).toMatchObject({ ok: false })
      }
      expect(noteWrite).not.toHaveBeenCalled()
    })
  })
})

describe("add_items", () => {
  const add = (list: unknown[], request_id = REQUEST) => call(addItems, { request_id, items: list })

  it("名前とメモを今の世代の鍵で暗号化し、入力の順で ID を返す", async () => {
    const result = await data(addItems, {
      request_id: REQUEST,
      items: [{ name: " バナナ ", quantity: 3, memo: "青め", tag_ids: [id(500)] }, { name: "卵", memo: " \n" }],
    })
    const [banana, egg] = written
    expect(result).toEqual({
      items: [
        { id: banana.entityId, status: "done" },
        { id: egg.entityId, status: "done" },
      ],
    })
    const patch = banana.patch as Record<string, unknown>
    expect(patch).toMatchObject({ quantity: 3, tagIds: [id(500)] })
    expect(patch).not.toHaveProperty("groupId")
    expect(String(patch.name)).toMatch(/^e1\.p1\./)
    expect(await open({ table: "items", column: "name", rowId: banana.entityId }, patch.name)).toBe("バナナ")
    expect(await open({ table: "items", column: "memo", rowId: banana.entityId }, patch.memo)).toBe("青め")
    expect(egg.patch).toMatchObject({ quantity: 1, memo: null, tagIds: [] })
  })

  it("同じ商品を 2 つ入れても、別の行になる。request_id か入力が違えば、別の要求になる", async () => {
    await add([{ name: "卵" }, { name: "卵" }])
    await add([{ name: "卵" }, { name: "卵" }], "request-2")
    await add([{ name: "卵" }])
    expect(new Set(written.map(({ entityId }) => entityId)).size).toBe(5)
    expect(new Set(written.map(({ opId }) => opId)).size).toBe(5)
  })

  // Scenario: 1 件でも規則に合わなければ何も書かない
  it.each<[string, Record<string, unknown>, string]>([
    ["101 文字の名前", { name: "ひ".repeat(101) }, "name"],
    ["空の名前", { name: "  " }, "name"],
    ["制御文字の入った名前", { name: "ひみつ\nの商品" }, "name"],
    ["暗号文の形の名前", { name: "e1.ひみつ" }, "name"],
    ["名前がない", { quantity: 1 }, "name"],
    ["数量 0", { name: "ひみつ", quantity: 0 }, "quantity"],
    ["2001 文字のメモ", { name: "x", memo: "ひ".repeat(2001) }, "memo"],
    ["暗号文の形のメモ", { name: "x", memo: "e1.ひみつ" }, "memo"],
    ["ID でないタグ", { name: "x", tag_ids: ["ひみつ"] }, "tag_ids"],
  ])("2 件目が %s なら、何番目のどの欄かを値なしで返し、何も書かない", async (_, wrong, field) => {
    const result = await add([{ name: "卵" }, wrong])
    expect(result).toMatchObject({ ok: false, code: "invalid_input" })
    expect(result).toHaveProperty("message", expect.stringContaining(`items の 2 番目: ${field}`))
    expect(JSON.stringify(result)).not.toMatch(/ひ|1 番目/)
    expect(push).not.toHaveBeenCalled()
  })

  it("個人のものでないタグがあれば、何番目かを返し、何も書かない", async () => {
    const result = await add([{ name: "卵", tag_ids: [id(500)] }, { name: "ひみつ", tag_ids: [id(500), UNKNOWN_TAG] }])
    expect(result).toMatchObject({ ok: false, code: "invalid_input", message: expect.stringContaining("items の 2 番目の tag_ids") })
    expect(JSON.stringify(result)).not.toContain("ひみつ")
    expect(push).not.toHaveBeenCalled()
  })

  it("0 件・51 件と、知らない項目は断る。知らない項目の名前は返さない", async () => {
    const wrong = [[], Array(51).fill({ name: "卵" }), [{ name: "卵", ひみつ: 1 }]]
    for (const list of wrong) {
      const result = await add(list)
      expect(result).toMatchObject({ ok: false, code: "invalid_input" })
      expect(JSON.stringify(result)).not.toContain("ひみつ")
    }
    const extra = await call(addItems, { request_id: REQUEST, items: [{ name: "卵" }], ひみつ: 1 })
    expect(extra).toMatchObject({ ok: false, message: "使えない項目があるか、入力の形が違います。" })
    expect(push).not.toHaveBeenCalled()
  })

  it("合わない所が多くても、並べる数を抑える", async () => {
    const result = await add(Array(50).fill({ name: "", quantity: 0 }))
    if (result.ok) throw new Error("通ってしまった")
    expect(result.message.match(/番目/g)).toHaveLength(10)
  })

  it("途中で止まったら、書けた分と残りを分けて返し、続きでは残りだけを書く", async () => {
    let count = 0
    decide = () => {
      if (++count === 2) throw new Error("db")
      return "applied"
    }
    const list = [{ name: "卵" }, { name: "牛乳" }, { name: "豆乳" }]
    const first = await add(list)
    expect(first).toMatchObject({
      ok: false,
      code: "interrupted",
      data: { items: [{ status: "done" }, { status: "pending" }, { status: "pending" }] },
    })
    // 続きの前にタグや商品の状態が変わっても、始めた要求は確かめ直さない
    const second = await add(list)
    expect(second).toMatchObject({ ok: true, data: { items: [{ status: "done" }, { status: "done" }, { status: "done" }] } })
    expect(written).toHaveLength(3)
    expect(push.mock.lastCall![1]).toHaveLength(2)
    // お知らせには、その呼び出しで新しく書く数だけを足す
    expect(noteWrite.mock.calls.map(([, notice]) => notice.itemCount)).toEqual([3, 2])
  })
})

describe("update_item", () => {
  const update = (input: Record<string, unknown>) => call(updateItem, { request_id: REQUEST, id: id(2), ...input })

  it("入れた欄だけを変え、その欄の前の値を返す", async () => {
    const result = await update({ name: "無脂肪乳", memo: null })
    expect(result).toEqual({
      ok: true,
      data: { id: id(2), status: "done", previous: { name: "牛乳", memo: "低脂肪" } },
    })
    const [op] = written
    expect(op).toMatchObject({ entity: "item", entityId: id(2), type: "update" })
    const patch = op.patch as Record<string, unknown>
    expect(Object.keys(patch).sort()).toEqual(["memo", "name"])
    expect(patch.memo).toBeNull()
    expect(await open({ table: "items", column: "name", rowId: id(2) }, patch.name)).toBe("無脂肪乳")
  })

  it("数量とタグを変え、前のタグを返す", async () => {
    expect(await update({ id: id(1), quantity: 9, tag_ids: [] })).toMatchObject({
      data: { previous: { quantity: 1, tag_ids: [id(500)] } },
    })
    expect(written[0].patch).toEqual({ quantity: 9, tagIds: [] })
  })

  it("呼び直しでは、前の値を返さない", async () => {
    await update({ quantity: 9 })
    expect(await update({ quantity: 9 })).toEqual({ ok: true, data: { id: id(2), status: "done" } })
  })

  it("呼び直すまでの間に商品が消えていても、済みと返す", async () => {
    await update({ quantity: 9 })
    items = []
    expect(await update({ quantity: 9 })).toMatchObject({ ok: true, data: { status: "done" } })
  })

  it("一部の欄が端末の新しい変更に負けたら、今の値を見るよう返す", async () => {
    decide = () => "partial"
    expect(await update({ quantity: 9 })).toMatchObject({
      ok: true,
      data: { status: "partial", note: expect.stringContaining("list_items") },
    })
  })

  it("ない商品と読めない商品は、同じ「見つかりません」で断る", async () => {
    items.push(await item(4, "x", { name: "平文の名前" }), await item(5, "x", { memo: "e1.p1.broken" }))
    const answers = []
    for (const target of [id(100), id(4), id(5)]) {
      const result = await update({ id: target, quantity: 9 })
      answers.push(JSON.stringify(result).replaceAll(target, "ID"))
    }
    expect(new Set(answers).size).toBe(1)
    expect(answers[0]).toContain("not_found")
    expect(push).not.toHaveBeenCalled()
  })

  it("変える欄がない・個人のものでないタグ・規則に合わない名前は断る", async () => {
    for (const input of [{}, { tag_ids: [UNKNOWN_TAG] }, { name: "ひ".repeat(101) }, { quantity: 1.5 }, { group_id: id(1) }]) {
      const result = await update(input)
      expect(result).toMatchObject({ ok: false, code: "invalid_input" })
      expect(JSON.stringify(result)).not.toContain("ひ")
    }
    expect(push).not.toHaveBeenCalled()
  })

  it("確かめた後に商品が消えて断られたら、理由を返し、前の値は返さない", async () => {
    decide = () => "conflict:deleted"
    const result = await update({ quantity: 9 })
    expect(result).toMatchObject({ ok: false, code: "rejected", data: { status: "failed", reason: "deleted" } })
    expect(JSON.stringify(result)).not.toContain("previous")
  })
})

describe("delete_items", () => {
  const egg = { id: id(1), name: "卵" }
  const milk = { id: id(2), name: "牛乳" }
  const soy = { id: id(3), name: "豆乳" }
  const remove = (list: unknown[], request_id = REQUEST) => call(deleteItems, { request_id, items: list })

  it("ID と名前の合う商品だけを、お知らせを残してから消し、名前は返さない", async () => {
    push.mockImplementationOnce(async (...args) => {
      // 個人の商品では、消した商品の名前を残さない
      expect(noted()).toEqual([["me", { kind: "mcp_items_deleted", itemCount: 2 }]])
      return push.getMockImplementation()!(...args)
    })
    const result = await remove([milk, egg])
    expect(result).toEqual({
      ok: true,
      data: {
        items: [
          { id: id(2), status: "done" },
          { id: id(1), status: "done" },
        ],
      },
    })
    expect(written.map(({ entity, entityId, type, patch }) => ({ entity, entityId, type, patch }))).toEqual([
      { entity: "item", entityId: id(2), type: "delete", patch: undefined },
      { entity: "item", entityId: id(1), type: "delete", patch: undefined },
    ])
  })

  // Scenario: 名前が合わなければ消さない
  it.each([
    ["違う名前", "ひみつ"],
    ["ほかの商品の名前", "豆乳"],
    ["名前の一部", "牛"],
    ["空の名前", ""],
    ["前後に空白のある名前", " 牛乳"],
  ])("2 件のうち 1 件が%sなら、何も消さず、合わない ID だけを返す", async (_, name) => {
    const result = await remove([egg, { ...milk, name }])
    expect(result).toEqual({
      ok: false,
      code: "not_found",
      message: expect.stringContaining("何も消していません"),
      data: { not_found_ids: [id(2)] },
    })
    expect(JSON.stringify(result)).not.toMatch(/ひみつ|牛|豆乳|卵/)
    expect(push).not.toHaveBeenCalled()
    expect(noteWrite).not.toHaveBeenCalled()
  })

  it("消し終わった商品を別の request_id で呼び直すと、前に消えていることがあると伝える", async () => {
    await remove([egg])
    items = items.filter((candidate) => candidate.id !== id(1))
    const result = await remove([egg], "another-request")
    expect(result).toMatchObject({ ok: false, code: "not_found", data: { not_found_ids: [id(1)] } })
    expect(result).toHaveProperty("message", expect.stringContaining("この呼び出しでは、何も消していません"))
    expect(result).toHaveProperty("message", expect.stringContaining("前の呼び出しで消えた商品"))
    expect(noteWrite).toHaveBeenCalledTimes(1)
  })

  it("名前の違い・ない商品・読めない商品は、同じ答えで断る", async () => {
    items.push(await item(4, "x", { name: "平文の名前" }), await item(5, "x", { memo: "e1.p1.broken" }))
    const answers = []
    for (const target of [{ ...egg, name: "違う" }, { id: id(100), name: "x" }, { id: id(4), name: "平文の名前" }, { id: id(5), name: "x" }]) {
      const result = await remove([target])
      answers.push(JSON.stringify(result).replaceAll(target.id, "ID"))
    }
    expect(new Set(answers).size).toBe(1)
    expect(push).not.toHaveBeenCalled()
  })

  it("今の規則に合わない古い名前の商品も、名前が同じなら消せる", async () => {
    const old = ` 改行\nのある${"長".repeat(100)} `
    items.push(await item(4, old))
    expect(await remove([{ id: id(4), name: old }])).toMatchObject({ ok: true })
  })

  it("0 件・21 件・同じ ID の重なり・名前のない商品・知らない項目は、値を返さずに断る", async () => {
    const many = Array.from({ length: 21 }, (_, i) => ({ id: id(i), name: "ひみつ" }))
    for (const list of [[], many, [egg, egg], [egg, { ...egg, name: "ひみつ" }], [{ id: id(1) }], [{ id: "ひみつ", name: "x" }], [{ ...egg, ひみつ: 1 }]]) {
      const result = await remove(list)
      expect(result).toMatchObject({ ok: false, code: "invalid_input" })
      expect(JSON.stringify(result)).not.toContain("ひみつ")
    }
    expect(readTargets).not.toHaveBeenCalled()
  })

  // Scenario: 済んだ削除の呼び直しは済みと返る
  it("消し終わった後の呼び直しは済みと返り、お知らせを増やさず、何も書かない", async () => {
    const first = await remove([egg, milk])
    items = []
    expect(await remove([egg, milk])).toEqual(first)
    expect(noteWrite).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledTimes(1)
  })

  describe("進行中のリストに入っている商品（#433）", () => {
    const entry = async (n: number, name: string) => ({
      id: id(n),
      name: await encryptValue(key, { table: "list_items", column: "name", rowId: id(n) }, name),
    })

    // Scenario: 進行中のリストに入っている商品は消せない
    it("1 件でも入っていれば、何も消さず、お知らせも残さず、その ID だけを返す", async () => {
      activeEntries = [await entry(700, "卵"), await entry(701, "パン")]
      const result = await remove([milk, egg])
      expect(result).toEqual({
        ok: false,
        code: "in_active_list",
        message: expect.stringMatching(/進行中の買い物リスト.*何も消していません/),
        data: { in_active_list_ids: [id(1)] },
      })
      expect(JSON.stringify(result)).not.toMatch(/卵|牛乳|パン/)
      expect(push).not.toHaveBeenCalled()
      expect(noteWrite).not.toHaveBeenCalled()
    })

    it("ID と名前の合わない商品が混じるときは、先に「見つかりません」を返す", async () => {
      activeEntries = [await entry(700, "卵")]
      expect(await remove([egg, { ...milk, name: "違う" }])).toMatchObject({
        code: "not_found",
        data: { not_found_ids: [id(2)] },
      })
    })

    it("リストの商品が多すぎて確かめられなければ、消さずに断る", async () => {
      activeEntries = null
      expect(await remove([egg])).toMatchObject({
        ok: false,
        code: "active_lists_too_large",
        message: expect.stringContaining("何も消していません"),
      })
      expect(push).not.toHaveBeenCalled()
      expect(noteWrite).not.toHaveBeenCalled()
    })

    it("消し終わった後に同じ名前の商品がリストに入っても、呼び直しは済みと返る", async () => {
      const first = await remove([egg])
      activeEntries = [await entry(700, "卵")]
      expect(await remove([egg])).toEqual(first)
    })

    it("読めないリストの商品は、同じ名前とみなさない", async () => {
      activeEntries = [{ id: id(700), name: "" }, { id: id(701), name: "卵" }]
      expect(await remove([egg])).toMatchObject({ ok: true })
    })

    it("途中で止まった後に残りがリストに入ったら、もう消さず、消した分も返す", async () => {
      let count = 0
      decide = () => {
        if (++count === 2) throw new Error("db")
        return "applied"
      }
      await remove([egg, milk])
      activeEntries = [await entry(700, "牛乳")]
      const result = await remove([egg, milk])
      expect(result).toMatchObject({
        code: "in_active_list",
        data: { in_active_list_ids: [id(2)], items: [{ id: id(1), status: "done" }] },
      })
      expect(result).toHaveProperty("message", expect.not.stringContaining("何も消していません"))
      expect(written).toHaveLength(1)
    })

    it("道具の説明に、消せないことを書く", () => {
      expect(deleteItems.description).toContain("進行中の買い物リストに入っている商品")
    })
  })

  describe("1 件目を消した所で止まった後の呼び直し", () => {
    beforeEach(async () => {
      let count = 0
      decide = () => {
        if (++count === 2) throw new Error("db")
        return "applied"
      }
      expect(await remove([egg, milk, soy])).toMatchObject({
        ok: false,
        code: "interrupted",
        data: { items: [{ status: "done" }, { status: "pending" }, { status: "pending" }] },
      })
      items = items.filter((candidate) => candidate.id !== id(1))
    })

    it("消えた商品を「見つかりません」とせず、残りを消す", async () => {
      expect(await remove([egg, milk, soy])).toMatchObject({
        ok: true,
        data: { items: [{ status: "done" }, { status: "done" }, { status: "done" }] },
      })
      expect(written.map(({ entityId }) => entityId)).toEqual([id(1), id(2), id(3)])
    })

    it("その間に残りの名前が変わっていれば、もう消さず、消した分と合わない ID を返す", async () => {
      items = [await item(2, "低脂肪乳"), await item(3, "豆乳")]
      const result = await remove([egg, milk, soy])
      expect(result).toMatchObject({
        ok: false,
        code: "not_found",
        message: expect.stringContaining("新しい request_id"),
        data: { not_found_ids: [id(2)], items: [{ id: id(1), status: "done" }] },
      })
      expect(result).toHaveProperty("message", expect.not.stringContaining("何も消していません"))
      expect(written).toHaveLength(1)
    })
  })
})

describe("create_shopping_list", () => {
  const input = { request_id: REQUEST, name: "西友", item_ids: [id(1), id(2), id(3)] }
  const listItems = () => written.filter(({ entity }) => entity === "listItem")

  it("リストを先に書き、商品の名前・数量・メモ・タグを新しい行の鍵で写す", async () => {
    const result = await data(createList, input)
    const [list, ...entries] = written
    expect(list).toMatchObject({ entity: "list", type: "create" })
    expect(await open({ table: "shopping_lists", column: "name", rowId: list.entityId }, (list.patch as { name: string }).name)).toBe("西友")
    expect(result).toEqual({
      list_id: list.entityId,
      written_count: 3,
      pending_item_ids: [],
      failed_items: [],
      skipped_item_ids: [],
    })
    const copied = await Promise.all(
      entries.map(async ({ entityId, patch }) => {
        const p = patch as Record<string, unknown>
        expect(p).toMatchObject({ listId: list.entityId, checked: false })
        return [
          await open({ table: "list_items", column: "name", rowId: entityId }, p.name),
          p.quantity,
          p.memo === null ? null : await open({ table: "list_items", column: "memo", rowId: entityId }, p.memo),
          p.tagIds,
        ]
      })
    )
    expect(copied).toEqual([
      ["卵", 1, null, [id(500)]],
      ["牛乳", 2, "低脂肪", []],
      ["豆乳", 3, null, []],
    ])
  })

  it("同じ ID を 2 度入れても、1 件だけ写す", async () => {
    expect(await data(createList, { ...input, item_ids: [id(1), id(1)] })).toMatchObject({ written_count: 1 })
  })

  // Scenario: 使えない商品があればリストを作らない
  it("使えない商品が 1 つでもあれば、その ID を返し、リストも作らない", async () => {
    items.push(await item(4, "x", { name: "平文の名前" }))
    const result = await call(createList, { ...input, item_ids: [id(1), id(100), id(4)] })
    expect(result).toMatchObject({ ok: false, code: "not_found", data: { not_found_ids: [id(100), id(4)] } })
    expect(push).not.toHaveBeenCalled()
  })

  it("0 件・101 件と、101 文字のリスト名は断る", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => id(i))
    for (const wrong of [{ item_ids: [] }, { item_ids: ids }, { name: "ひ".repeat(101) }]) {
      const result = await call(createList, { ...input, ...wrong })
      expect(result).toMatchObject({ ok: false, code: "invalid_input" })
      expect(JSON.stringify(result)).not.toContain("ひ")
    }
    expect(push).not.toHaveBeenCalled()
  })

  // Scenario: 途中で止まったリストの作成を続けられる
  it("途中で止まったら、続きから書く。その間に消えた商品は飛ばして ID を返す", async () => {
    let count = 0
    decide = () => {
      if (++count === 3) throw new Error("db")
      return "applied"
    }
    const first = await call(createList, input)
    expect(first).toMatchObject({
      ok: false,
      code: "interrupted",
      data: { written_count: 1, pending_item_ids: [id(2), id(3)] },
    })
    // 書き終えた卵と、まだの豆乳が消えた
    items = items.filter((candidate) => candidate.id === id(2))
    const second = await data(createList, input)
    expect(second).toMatchObject({ written_count: 2, pending_item_ids: [], skipped_item_ids: [id(3)] })
    expect(written.filter(({ entity }) => entity === "list")).toHaveLength(1)
    expect(listItems()).toHaveLength(2)
    // 商品だけを書く続きでは、リストを数え直さない
    expect(noted()).toEqual([["me", { kind: "mcp_list_created", itemCount: 1 }]])
  })

  it("リストを書くときに止まったら、商品は書かず、続きから全部を書く", async () => {
    push.mockRejectedValueOnce(new Error("db"))
    expect(await call(createList, input)).toMatchObject({
      ok: false,
      code: "interrupted",
      data: { written_count: 0, pending_item_ids: input.item_ids },
    })
    expect(push).toHaveBeenCalledTimes(1)
    expect(await data(createList, input)).toMatchObject({ written_count: 3 })
  })

  it("リストだけ書けて止まり、続きの前に商品が全部消えたら、空のリストが残ったことを伝える", async () => {
    decide = ({ entity }) => {
      if (entity === "listItem") throw new Error("db")
      return "applied"
    }
    await call(createList, input)
    items = []
    expect(await data(createList, input)).toMatchObject({
      written_count: 0,
      skipped_item_ids: input.item_ids,
      note: expect.stringContaining("空のリスト"),
    })
  })

  // Scenario: 断られた操作は呼び直しても済みと返らない
  it("途中から断られたら、書けた数・断られた商品・残ったリストの扱いを返し、呼び直しても同じになる", async () => {
    let count = 0
    decide = () => (++count > 2 ? "rejected:invalid_reference" : "applied")
    for (let i = 0; i < 2; i++) {
      const result = await call(createList, input)
      expect(result).toMatchObject({
        ok: false,
        code: "rejected",
        message: expect.stringMatching(/新しい request_id.*アプリで消す/),
        data: {
          list_id: written[0].entityId,
          written_count: 1,
          failed_items: [
            { id: id(2), reason: "invalid_reference" },
            { id: id(3), reason: "invalid_reference" },
          ],
        },
      })
    }
  })

  it("リストを断られたら、商品は書かない", async () => {
    decide = () => "rejected:key_mismatch"
    expect(await call(createList, input)).toMatchObject({ ok: false, code: "rejected", data: { written_count: 0 } })
    expect(push).toHaveBeenCalledTimes(1)
  })
})
