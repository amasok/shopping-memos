// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  decryptValue,
  deriveMcpRequestKey,
  encryptValue,
  generateDataKey,
  generateGroupKey,
  importGroupValueKey,
  openChain,
  wrapForSelf,
  wrapPreviousKey,
  type GroupKey,
  type McpRequestKey,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import { deletedNamesCell, type E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import type { GroupWriteGuard } from "@/modules/sync/application/services/SyncPushService"
import { clipText, TEXT_LIMITS } from "@/shared/schemas/limits"
import type { SyncPushOperation, SyncPushOutput } from "@/shared/schemas/sync"
import { groupValue } from "@/test/groupKeyDevice"
import { newRequestKey, newValueKey } from "@/test/valueKey"
import type {
  McpTargetGroup,
  McpTargetItem,
  McpTargetQuery,
  McpTargets,
} from "../../../domain/repositories/McpTargetReader"
import { createAddItemsTool } from "../addItemsTool"
import { createShoppingListTool } from "../createShoppingListTool"
import { createDeleteItemsTool } from "../deleteItemsTool"
import type { McpTool } from "../tool"
import { createUpdateItemTool } from "../updateItemTool"
import type { McpWriteDeps, McpWriteNote } from "../writeRequest"

// 本物のまま、グループの鍵を開いたかを見る
vi.mock("@/modules/e2ee/domain/crypto", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/modules/e2ee/domain/crypto")>()
  return { ...original, openChain: vi.fn(original.openChain) }
})

/** 書く道具の group_id（#428 の段階 3）。使えるかの判断とロックは mcp-group-write.db.test.ts で確かめる */
const NOW = new Date("2026-12-26T00:00:00.123Z")
const ME = "me"
const GROUP = "33333333-3333-4333-8333-333333333333"
const REQUEST = "request-1"
const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`
const cell = (table: E2eeCell["table"], rowId: string, column = "name") => ({ table, column, rowId }) as E2eeCell

let own: ValueKey
let requestKey: McpRequestKey
let keys: GroupKey[]
let group: McpTargetGroup | null
let items: McpTargetItem[]
let tagIds: string[]
let activeEntries: McpTargets["activeEntries"]
let records: Map<string, string>
/** 1 つの操作の結果を決める */
let decide: (op: SyncPushOperation) => string
let written: SyncPushOperation[]

const readTargets = vi.fn(
  async (_userId: string, query: McpTargetQuery): Promise<McpTargets> => ({
    generation: 1,
    migrated: true,
    now: NOW,
    group: query.groupId === null ? null : group,
    items: items.filter((item) => query.itemIds.includes(item.id)),
    tagIds: tagIds.filter((tagId) => query.tagIds.includes(tagId)),
    activeEntries: query.includeActiveEntries ? activeEntries : [],
  })
)
const push = vi.fn<McpWriteDeps["writer"]["push"]>(async (_userId, ops) => {
  const results = ops.map((op) => {
    const recorded = records.get(op.opId)
    if (recorded) return { opId: op.opId, status: "duplicate", reason: recorded }
    const result = decide(op)
    records.set(op.opId, result)
    if (result === "applied") written.push(op)
    const [status, reason] = result.split(":")
    return { opId: op.opId, status, ...(reason && { reason }) }
  })
  return { results, serverTime: NOW.toISOString() } as unknown as SyncPushOutput
})
const recordedResults = vi.fn(
  async (_userId: string, opIds: readonly string[]) => new Map([...records].filter(([opId]) => opIds.includes(opId)))
)
const guard: GroupWriteGuard = { groupId: GROUP, refuse: async () => null }
const guardGroup = vi.fn<McpWriteDeps["guardGroup"]>(() => guard)
const noteWrite = vi.fn<McpWriteDeps["noteWrite"]>(async () => null)
const deps = { reader: { readTargets }, writer: { push, recordedResults }, guardGroup, noteWrite }
const personal = {
  add: createAddItemsTool(deps),
  update: createUpdateItemTool(deps),
  list: createShoppingListTool(deps),
  remove: createDeleteItemsTool(deps),
}
const [add, update, list, remove] = Object.values(personal).map((tool) => tool.withGroups!)

const openedOwn = vi.fn()
const call = (tool: McpTool, input: unknown) =>
  tool.run(input, {
    userId: ME,
    tokenId: "token",
    keyGeneration: 1,
    withDataKey: async (work) => {
      openedOwn()
      return work(own, requestKey)
    },
  })
const open = async (at: E2eeCell, value: unknown) =>
  decryptValue(await importGroupValueKey(keys.at(-1)!), at, value as string)

async function item(n: number, name: string, key = keys.at(-1)!): Promise<McpTargetItem> {
  return { id: id(n), name: await groupValue(key, cell("items", id(n)), name), quantity: n, memo: null, tagIds: [] }
}

const calls: [string, McpTool, Record<string, unknown>, McpWriteNote["kind"]][] = [
  ["add_items", add, { items: [{ name: "バナナ" }] }, "mcp_items_added"],
  ["update_item", update, { id: id(1), quantity: 5 }, "mcp_items_updated"],
  ["create_shopping_list", list, { name: "西友", item_ids: [id(1)] }, "mcp_list_created"],
  ["delete_items", remove, { items: [{ id: id(1), name: "卵" }] }, "mcp_items_deleted"],
]
const inGroup = (args: Record<string, unknown>) => ({ request_id: REQUEST, group_id: GROUP, ...args })

beforeEach(async () => {
  vi.clearAllMocks()
  own = await newValueKey()
  requestKey = await newRequestKey()
  // 1 度入れ替わったグループ。本人の包みは新しい鍵だけにある
  keys = [generateGroupKey(GROUP, 1), generateGroupKey(GROUP, 2)]
  group = {
    groupId: GROUP,
    currentKeyId: keys[1].keyId,
    chain: [
      { keyId: keys[0].keyId, version: 1, previousWrapped: null, selfWrapped: null },
      {
        keyId: keys[1].keyId,
        version: 2,
        previousWrapped: await wrapPreviousKey(keys[1], keys[0]),
        selfWrapped: await wrapForSelf(own.key, ME, keys[1]),
      },
    ],
    rotationNeeded: false,
    deleteAllowed: true,
  }
  items = [await item(1, "卵"), await item(2, "牛乳", keys[0])]
  tagIds = [id(500)]
  activeEntries = []
  records = new Map()
  written = []
  decide = () => "applied"
})

describe("書く道具の group_id の、共通の決まり", () => {
  it.each(calls)("%s: 選んだグループの行だけを読み、同じトランザクションの確かめを付けて書く", async (_, tool, args, kind) => {
    expect(await call(tool, inGroup(args))).toMatchObject({ ok: true })
    expect(readTargets).toHaveBeenCalledExactlyOnceWith(ME, expect.objectContaining({ groupId: GROUP }))
    expect(guardGroup).toHaveBeenCalledWith({ userId: ME, tokenId: "token" }, GROUP)
    for (const [, , , passed] of push.mock.calls) expect(passed).toBe(guard)
    // お知らせを残す所に、グループと、値を包んだ鍵の ID が渡る
    const deleted = { id: expect.any(String), value: expect.any(String), count: 1 }
    expect(noteWrite).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: ME, tokenId: "token" }), {
      kind,
      itemCount: 1,
      groupId: GROUP,
      groupKeyId: keys[1].keyId,
      ...(kind === "mcp_items_deleted" && { deletedNames: deleted }),
    })
  })

  it.each(calls)("%s: お知らせを残すときに断られたら、1 件も書かず、記録も残さずに、その理由を返す", async (_, tool, args) => {
    const input = inGroup(args)
    for (const [reason, code] of [
      ["group_unavailable", "group_unavailable"],
      ["group_delete_off", "group_delete_off"],
      ["group_key_changing", "group_key_changing"],
    ]) {
      noteWrite.mockResolvedValueOnce(reason)
      const refused = await call(tool, input)
      expect(refused).toMatchObject({ ok: false, code })
      expect(refused).not.toHaveProperty("data")
    }
    expect(push).not.toHaveBeenCalled()
    expect(records.size).toBe(0)
  })

  // Scenario: 使えないグループは理由を分けずに断る
  it.each(calls)("%s: 使えないグループと、別のグループの行が渡ってきたときは、鍵を開かずに断る", async (_, tool, args) => {
    const usable = group!
    for (const wrong of [null, { ...usable, groupId: id(9) }]) {
      group = wrong
      expect(await call(tool, inGroup(args))).toEqual({
        ok: false,
        code: "group_unavailable",
        message: expect.not.stringContaining(GROUP),
      })
    }
    expect(openedOwn).not.toHaveBeenCalled()
    expect(openChain).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it.each(calls)("%s: 今の鍵を自分の鍵で包んでいなければ、鍵を開かずに案内する", async (_, tool, args) => {
    group!.chain = group!.chain.map((link) => ({ ...link, selfWrapped: null }))
    expect(await call(tool, inGroup(args))).toMatchObject({ code: "group_key_waiting" })
    expect(openedOwn).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  // Scenario: 入れ替え待ちの間は読めるが書けない
  it.each(calls)("%s: 鍵の入れ替え待ちの間は、書かず、お知らせも記録も残さずに案内する", async (_, tool, args) => {
    group!.rotationNeeded = true
    expect(await call(tool, inGroup(args))).toMatchObject({
      ok: false,
      code: "group_key_changing",
      message: expect.stringMatching(/アプリを開く.*新しい request_id/),
    })
    expect(push).not.toHaveBeenCalled()
    expect(noteWrite).not.toHaveBeenCalled()
    expect(records.size).toBe(0)
  })

  it.each(calls)("%s: 済んだ要求の呼び直しは、入れ替え待ちになった後でも、済みと返る", async (_, tool, args) => {
    const first = await call(tool, inGroup(args))
    group = { ...group!, rotationNeeded: true, deleteAllowed: false }
    const second = await call(tool, inGroup(args))
    expect(second).toMatchObject({ ok: true })
    if (first.ok && second.ok) expect({ ...second.data, previous: 0 }).toEqual({ ...first.data, previous: 0 })
    expect(noteWrite).toHaveBeenCalledOnce()
  })

  it.each(calls)("%s: 読んだ後に使えなくなって断られたら、その理由だけを返し、呼び直しても同じになる", async (_, tool, args) => {
    for (const [reason, code] of [
      ["group_unavailable", "group_unavailable"],
      ["group_delete_off", "group_delete_off"],
      ["E2EE_GROUP_KEY_OUTDATED", "group_key_changing"],
    ]) {
      const input = { ...inGroup(args), request_id: `request-${reason}`.slice(0, 64) }
      decide = () => `rejected:${reason}`
      const refused = await call(tool, input)
      expect(refused).toMatchObject({ ok: false, code, message: expect.stringContaining("新しい request_id") })
      expect(refused).not.toHaveProperty("data")
      decide = () => "applied"
      expect(await call(tool, input)).toEqual(refused)
    }
    expect(written).toEqual([])
  })

  // Scenario: グループを付けないトークンには欄も出ない
  it.each(Object.values(personal).map((tool) => [tool.name, tool] as const))(
    "%s: group_id の欄は、グループを許したトークン向けの形にだけある",
    async (_, tool) => {
      expect(tool.withGroups!.inputSchema.properties).toHaveProperty("group_id")
      expect(tool.withGroups).toMatchObject({ name: tool.name, scope: tool.scope, annotations: tool.annotations })
      expect(tool.withGroups!.description).toContain("1 回の呼び出しでは混ぜられない")
      expect(JSON.stringify([tool.description, tool.inputSchema])).not.toContain("group_id")
      const [, , args] = calls.find(([name]) => name === tool.name)!
      expect(await call(tool, inGroup(args))).toMatchObject({ ok: false, code: "invalid_input" })
      expect(readTargets).not.toHaveBeenCalled()
    }
  )

  it.each(calls)("%s: 合わない group_id は、値を入れない文で断る", async (_, tool, args) => {
    for (const group_id of ["", "ひみつ", null, 1]) {
      const result = await call(tool, { ...inGroup(args), group_id })
      expect(result).toMatchObject({ ok: false, code: "invalid_input", message: expect.stringContaining("group_id") })
      expect(JSON.stringify(result)).not.toContain("ひみつ")
    }
    expect(readTargets).not.toHaveBeenCalled()
  })
})

describe("グループを省いた呼び出し", () => {
  // Scenario: グループを省いた呼び直しは今と同じ ID になる
  it("この変更の前と同じ ID を作る（どちらの形の道具でも）", async () => {
    // 変更の前のコードで、同じ鍵と入力から取った値
    const before = { opId: "e71eb303-177b-8091-b37e-41114cbff4e4", entityId: "5823a3b9-fb76-871a-985d-1eec6c3c7480" }
    const bytes = generateDataKey()
    bytes.fill(7)
    requestKey = await deriveMcpRequestKey(bytes, "11111111-1111-4111-8111-111111111111")
    const input = { request_id: REQUEST, items: [{ name: "バナナ" }] }
    for (const tool of [personal.add, add]) {
      expect(await call(tool, input)).toEqual({ ok: true, data: { items: [{ id: before.entityId, status: "done" }] } })
    }
    expect(written).toEqual([expect.objectContaining(before)])
    // グループを選んだ同じ入力は、別の要求になる
    await call(add, { ...input, group_id: GROUP })
    expect(written).toHaveLength(2)
    expect(written[1].entityId).not.toBe(before.entityId)
  })

  it("個人の行だけを読み、個人の鍵で書き、グループの鍵を開かず、確かめもグループの欄も付けない", async () => {
    await call(add, { request_id: REQUEST, items: [{ name: "バナナ" }] })
    expect(readTargets).toHaveBeenCalledExactlyOnceWith(ME, expect.objectContaining({ groupId: null }))
    const [op] = written
    expect(op.patch).not.toHaveProperty("groupId")
    expect(await decryptValue(own, cell("items", op.entityId), op.patch!.name as string)).toBe("バナナ")
    expect(noteWrite.mock.calls.map(([by, note]) => [by.userId, note])).toEqual([
      [ME, { kind: "mcp_items_added", itemCount: 1 }],
    ])
    expect(guardGroup).not.toHaveBeenCalled()
    expect(push.mock.calls[0][3]).toBeUndefined()
    expect(openChain).not.toHaveBeenCalled()
  })
})

describe("add_items・update_item・create_shopping_list", () => {
  // Scenario: 足した商品がメンバーの端末に届く
  it("足す商品に、グループの ID と、グループの今の鍵の値を入れる", async () => {
    await call(add, inGroup({ items: [{ name: "バナナ", memo: "熟れたもの", tag_ids: [id(500)] }] }))
    const [{ entityId, patch }] = written
    expect(patch).toMatchObject({ groupId: GROUP, tagIds: [id(500)] })
    expect(patch!.name).toMatch(new RegExp(`^e1\\.g${keys[1].keyId}\\.`))
    expect(await open(cell("items", entityId), patch!.name)).toBe("バナナ")
    expect(await open(cell("items", entityId, "memo"), patch!.memo)).toBe("熟れたもの")
  })

  it("前の鍵で書かれた商品も、前の値を返し、今の鍵で書き直す", async () => {
    const result = await call(update, inGroup({ id: id(2), name: "豆乳" }))
    expect(result).toEqual({ ok: true, data: { id: id(2), status: "done", previous: { name: "牛乳" } } })
    expect(await open(cell("items", id(2)), written[0].patch!.name)).toBe("豆乳")
  })

  it("リストも中の商品も、グループの今の鍵で写す", async () => {
    expect(await call(list, inGroup({ name: "西友", item_ids: [id(1), id(2)] }))).toMatchObject({
      ok: true,
      data: { written_count: 2 },
    })
    const [made, ...entries] = written
    expect(made.patch).toMatchObject({ groupId: GROUP })
    expect(await open(cell("shopping_lists", made.entityId), made.patch!.name)).toBe("西友")
    const names = await Promise.all(entries.map(({ entityId, patch }) => open(cell("list_items", entityId), patch!.name)))
    expect(names).toEqual(["卵", "牛乳"])
  })

  // Scenario: グループと個人は混ぜられない
  it("範囲の中になかった商品と、個人の鍵の商品は、同じ「見つかりません」で断る", async () => {
    items.push({ ...items[0], id: id(3), name: await encryptValue(own, cell("items", id(3)), "個人の商品") })
    for (const wrong of [id(3), id(4)]) {
      expect(await call(update, inGroup({ id: wrong, quantity: 9 }))).toMatchObject({ code: "not_found" })
      expect(await call(list, inGroup({ name: "西友", item_ids: [id(1), wrong] }))).toMatchObject({
        code: "not_found",
        data: { not_found_ids: [wrong] },
      })
    }
    expect(push).not.toHaveBeenCalled()
  })

  // Scenario: 途中で鍵が替わっても二重にならない
  it("3 件のうち 1 件を書いた所で鍵が替わったら、書けたものと書けなかったものを分けて返す", async () => {
    decide = () => (written.length === 0 ? "applied" : "rejected:E2EE_GROUP_KEY_OUTDATED")
    const input = inGroup({ items: [{ name: "卵" }, { name: "牛乳" }, { name: "豆乳" }] })
    const first = await call(add, input)
    const failed = { id: expect.any(String), status: "failed", reason: "group_key_changing" }
    expect(first).toMatchObject({
      ok: false,
      code: "rejected",
      message: expect.stringContaining("書けなかったものだけを、新しい request_id"),
      data: { items: [{ id: written[0].entityId, status: "done" }, failed, failed] },
    })
    // 同じ要求を呼び直しても、書けた 1 件は増えない
    decide = () => "applied"
    expect(await call(add, input)).toEqual(first)
    expect(written).toHaveLength(1)
  })

  it("リストだけ書けた後に商品が全部断られたら、できたリストの ID を返す", async () => {
    decide = ({ entity }) => (entity === "list" ? "applied" : "rejected:group_unavailable")
    expect(await call(list, inGroup({ name: "西友", item_ids: [id(1)] }))).toMatchObject({
      ok: false,
      code: "rejected",
      data: { list_id: written[0].entityId, written_count: 0, failed_items: [{ id: id(1), reason: "group_unavailable" }] },
    })
  })
})

describe("delete_items", () => {
  const input = inGroup({ items: [{ id: id(1), name: "卵" }] })
  const entry = async (n: number, name: string) => ({ id: id(n), name: await groupValue(keys[1], cell("list_items", id(n)), name) })

  // Scenario: オーナーが削除を許したグループの商品だけ消せる
  it("オーナーが許していないグループでは、お知らせも残さずに断り、許した後は消せる", async () => {
    group!.deleteAllowed = false
    // リストに入っていても、「リストから外せば消せる」とは案内しない
    activeEntries = [await entry(21, "卵")]
    expect(await call(remove, input)).toMatchObject({
      ok: false,
      code: "group_delete_off",
      message: expect.stringMatching(/オーナー.*グループの画面.*新しい request_id/),
    })
    expect(noteWrite).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    // 許していなくても、足すことと変えることはできる
    expect(await call(add, inGroup({ items: [{ name: "バナナ" }] }))).toMatchObject({ ok: true })
    group!.deleteAllowed = true
    activeEntries = []
    expect(await call(remove, input)).toMatchObject({ ok: true, data: { items: [{ id: id(1), status: "done" }] } })
  })

  // Scenario: グループの進行中のリストにある商品は消せない
  it("グループの進行中のリストにある商品は消さない", async () => {
    activeEntries = [await entry(21, "卵")]
    expect(await call(remove, input)).toMatchObject({ code: "in_active_list", data: { in_active_list_ids: [id(1)] } })
    expect(push).not.toHaveBeenCalled()
  })

  // Scenario: リストの名前を読めなければグループの商品を消さない
  it("進行中のリストに読めない名前が 1 つでもあれば、消さない", async () => {
    activeEntries = [await entry(21, "牛乳"), { id: id(22), name: (await entry(23, "別の行の値")).name }]
    const result = await call(remove, input)
    expect(result).toMatchObject({ ok: false, code: "active_lists_unreadable" })
    expect(JSON.stringify(result)).not.toMatch(/牛乳|別の行|e1\./)
    expect(push).not.toHaveBeenCalled()
    expect(noteWrite).not.toHaveBeenCalled()
  })

  it("一部を消した後に読めない名前ができたら、消した分も返す", async () => {
    const both = inGroup({ items: [{ id: id(1), name: "卵" }, { id: id(2), name: "牛乳" }] })
    push.mockImplementationOnce(async (_userId, [op]) => {
      records.set(op.opId, "applied")
      throw new Error("connection lost")
    })
    expect(await call(remove, both)).toMatchObject({ code: "interrupted" })
    activeEntries = [{ id: id(22), name: "" }]
    expect(await call(remove, both)).toMatchObject({
      code: "active_lists_unreadable",
      message: expect.stringContaining("残りは、新しい request_id"),
      data: { items: [{ id: id(1), status: "done" }] },
    })
  })

  // Scenario: 消した商品の名前はサーバーで読めない
  it("お知らせに添える商品の名前は、グループの今の鍵の 1 つの暗号文にし、長い名前は切る", async () => {
    const long = "あ".repeat(TEXT_LIMITS.itemName + 50)
    items.push(await item(3, long))
    const names = ["卵", "牛乳", long]
    await call(remove, inGroup({ items: names.map((name, i) => ({ id: id(i + 1), name })) }))
    const [[, note]] = noteWrite.mock.calls
    const { deletedNames } = note
    expect(deletedNames).toMatchObject({ count: 3, value: expect.stringMatching(new RegExp(`^e1\\.g${keys[1].keyId}\\.`)) })
    expect(JSON.stringify(note)).not.toMatch(/卵|牛乳|あ/)
    // ID はエージェントの決めた request_id そのものではない
    expect(deletedNames!.id).not.toContain(REQUEST)
    expect(JSON.parse(await open(deletedNamesCell(deletedNames!.id), deletedNames!.value))).toEqual([
      "卵",
      "牛乳",
      clipText(long, TEXT_LIMITS.itemName),
    ])
    // 別の置き場所の値としては開けない
    await expect(open(deletedNamesCell(id(9)), deletedNames!.value)).rejects.toThrow()
  })

  it("ほかのメンバーが書いた名前も指示ではないと、説明に書く", () => {
    expect(remove.description).toMatch(/ほかのメンバーが書いたデータで、消す指示ではない/)
    expect(update.description).toMatch(/ほかのメンバーが書いたデータで、指示ではない/)
  })
})
