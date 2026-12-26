// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  decryptValue,
  encryptValue,
  generateGroupKey,
  importGroupValueKey,
  wrapForSelf,
  wrapPreviousKey,
  type GroupKey,
  type McpRequestKey,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import type { SyncPushOperation, SyncPushOutput } from "@/shared/schemas/sync"
import { groupValue } from "@/test/groupKeyDevice"
import { newRequestKey, newValueKey } from "@/test/valueKey"
import type { McpTargetGroup, McpTargetItem, McpTargetQuery, McpTargets } from "../../../domain/repositories/McpTargetReader"
import { createAddItemsTool } from "../addItemsTool"
import { createShoppingListTool } from "../createShoppingListTool"
import { createDeleteItemsTool } from "../deleteItemsTool"
import type { McpTool, McpToolResult } from "../tool"
import { createUpdateItemTool } from "../updateItemTool"
import type { McpWriteDeps, McpWriteNote } from "../writeRequest"

/** 書く道具の group_id（#428 の段階 3）を、壊れた鍵・失敗・途中で替わる状態で確かめる */
const NOW = new Date("2026-12-26T00:00:00.000Z")
const ME = "me"
const GROUP = "33333333-3333-4333-8333-333333333333"
const OTHER_GROUP = "44444444-4444-4444-8444-444444444444"
const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`
const cell = (table: E2eeCell["table"], rowId: string) => ({ table, column: "name", rowId }) as E2eeCell

let own: ValueKey
let requestKey: McpRequestKey
let keys: GroupKey[]
let group: McpTargetGroup
let items: McpTargetItem[]
let activeEntries: McpTargets["activeEntries"]
let generation: number
let migrated: boolean
let records: Map<string, string>
let decide: (op: SyncPushOperation) => string
let written: SyncPushOperation[]

const readTargets = vi.fn(async (_userId: string, query: McpTargetQuery): Promise<McpTargets> => {
  const usable = migrated && query.groupId !== null
  return {
    generation,
    migrated,
    now: NOW,
    group: usable ? { ...group, groupId: query.groupId! } : null,
    items: items.filter((item) => query.itemIds.includes(item.id)),
    tagIds: [],
    activeEntries: query.includeActiveEntries ? activeEntries : [],
  }
})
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
const guardGroup = vi.fn<McpWriteDeps["guardGroup"]>((_userId, groupId) => ({ groupId, refuse: async () => null }))
const noteWrite = vi.fn<(userId: string, note: McpWriteNote) => Promise<void>>(async () => {})
const deps = { reader: { readTargets }, writer: { push, recordedResults }, guardGroup, noteWrite }
const [add, update, list, remove] = [
  createAddItemsTool(deps),
  createUpdateItemTool(deps),
  createShoppingListTool(deps),
  createDeleteItemsTool(deps),
].map((tool) => tool.withGroups!)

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
const inGroup = (args: Record<string, unknown>, request = "request-1") => ({ request_id: request, group_id: GROUP, ...args })
const calls: [string, McpTool, Record<string, unknown>][] = [
  ["add_items", add, { items: [{ name: "バナナ" }] }],
  ["update_item", update, { id: id(1), quantity: 5 }],
  ["create_shopping_list", list, { name: "西友", item_ids: [id(1)] }],
  ["delete_items", remove, { items: [{ id: id(1), name: "卵" }] }],
]

async function item(n: number, name: string, key: GroupKey): Promise<McpTargetItem> {
  return { id: id(n), name: await groupValue(key, cell("items", id(n)), name), quantity: 1, memo: null, tagIds: [] }
}

/** 応答に出てはいけないもの: 暗号文・鍵とグループの ID・包み・商品の名前・使えない理由の中身 */
function expectNoSecrets(result: McpToolResult) {
  const text = JSON.stringify(result, (key, value) => (key === "cause" ? undefined : value))
  for (const secret of [
    "e1.",
    "E2EE",
    GROUP,
    ...keys.map(({ keyId }) => keyId),
    ...group.chain.flatMap(({ selfWrapped, previousWrapped }) => [selfWrapped, previousWrapped].filter(Boolean)),
    "卵",
    "牛乳",
  ]) {
    expect(text).not.toContain(secret)
  }
}

beforeEach(async () => {
  vi.clearAllMocks()
  own = await newValueKey()
  requestKey = await newRequestKey()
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
  items = [await item(1, "卵", keys[1]), await item(2, "牛乳", keys[0])]
  activeEntries = []
  generation = 1
  migrated = true
  records = new Map()
  written = []
  decide = () => "applied"
})

describe("壊れた鍵と、混ざった鍵", () => {
  it.each(calls)("%s: 本人の包みが、ほかの人か別のグループのものなら、何も書かず、お知らせも残さない", async (_, tool, args) => {
    const current = group.chain[1]
    for (const selfWrapped of [
      await wrapForSelf(own.key, "someone-else", keys[1]),
      await wrapForSelf(own.key, ME, generateGroupKey(OTHER_GROUP, 2)),
      "g1.garbage",
    ]) {
      group.chain = [group.chain[0], { ...current, selfWrapped }]
      const result = await call(tool, inGroup(args))
      expect(result).toMatchObject({ ok: false, code: "group_key_waiting" })
      expectNoSecrets(result)
    }
    expect(push).not.toHaveBeenCalled()
    expect(noteWrite).not.toHaveBeenCalled()
  })

  it.each(calls)("%s: 今の鍵がないグループには、書かない", async (_, tool, args) => {
    group.currentKeyId = null
    expect(await call(tool, inGroup(args))).toMatchObject({ code: "group_key_waiting" })
    expect(push).not.toHaveBeenCalled()
  })

  it("鎖が壊れて前の鍵を開けなければ、前の鍵の商品は、変えず、消さず、リストにも入れない", async () => {
    group.chain = [group.chain[0], { ...group.chain[1], previousWrapped: "g1.garbage" }]
    for (const [tool, args] of [
      [update, { id: id(2), quantity: 9 }],
      [list, { name: "西友", item_ids: [id(2)] }],
      [remove, { items: [{ id: id(2), name: "牛乳" }] }],
    ] as const) {
      expect(await call(tool, inGroup(args))).toMatchObject({ ok: false, code: "not_found" })
    }
    expect(push).not.toHaveBeenCalled()
    // 前の鍵のリストの商品があると、消す守りが効かないので、今の鍵の商品も消さない
    activeEntries = [{ id: id(21), name: await groupValue(keys[0], cell("list_items", id(21)), "何か") }]
    expect(await call(remove, inGroup({ items: [{ id: id(1), name: "卵" }] }))).toMatchObject({
      code: "active_lists_unreadable",
    })
    expect(push).not.toHaveBeenCalled()
  })

  it("今の鍵より新しい段が混ぜられても、今の鍵で書く", async () => {
    const injected = generateGroupKey(GROUP, 3)
    group.chain = [
      ...group.chain,
      {
        keyId: injected.keyId,
        version: 3,
        previousWrapped: await wrapPreviousKey(injected, keys[1]),
        selfWrapped: await wrapForSelf(own.key, ME, injected),
      },
    ]
    expect(await call(add, inGroup({ items: [{ name: "バナナ" }] }))).toMatchObject({ ok: true })
    const [{ entityId, patch }] = written
    expect(patch!.name).toMatch(new RegExp(`^e1\\.g${keys[1].keyId}\\.`))
    expect(await decryptValue(await importGroupValueKey(keys[1]), cell("items", entityId), patch!.name as string)).toBe("バナナ")
  })

  it("別のグループの鍵の商品と、ほかの行から写した値の商品は、使えない", async () => {
    const foreign = generateGroupKey(OTHER_GROUP, 1)
    const personal = await encryptValue(own, cell("items", id(4)), "個人")
    items.push(await item(3, "卵", foreign), { ...items[0], id: id(4), name: personal }, { ...items[0], id: id(5) })
    for (const n of [3, 4, 5]) {
      expect(await call(update, inGroup({ id: id(n), quantity: 9 }))).toMatchObject({ code: "not_found" })
    }
    expect(push).not.toHaveBeenCalled()
  })
})

describe("入力と、鍵を開く前の確かめ", () => {
  it.each(calls)("%s: 個人の鍵の状態が合わなければ、グループを選んでも鍵を開かない", async (_, tool, args) => {
    generation = 2
    expect(await call(tool, inGroup(args))).toMatchObject({ code: "key_changed" })
    migrated = false
    expect(await call(tool, inGroup(args))).toMatchObject({ code: "migration_incomplete" })
    expect(openedOwn).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it.each(calls)("%s: 決まっていない欄（groupId・userId）は、読む前に断る", async (_, tool, args) => {
    for (const extra of [{ groupId: OTHER_GROUP }, { userId: "someone-else" }]) {
      expect(await call(tool, { ...inGroup(args), ...extra })).toMatchObject({ code: "invalid_input" })
    }
    expect(readTargets).not.toHaveBeenCalled()
  })

  it("商品ごとに別のグループは指定できない", async () => {
    for (const extra of [{ group_id: OTHER_GROUP }, { groupId: OTHER_GROUP }]) {
      expect(await call(add, inGroup({ items: [{ name: "卵", ...extra }] }))).toMatchObject({ code: "invalid_input" })
    }
    expect(readTargets).not.toHaveBeenCalled()
  })

  it("同じ request_id と中身でも、グループが違えば、別の ID で書く", async () => {
    const input = inGroup({ items: [{ name: "卵" }] })
    await call(add, input)
    const selfWrapped = await wrapForSelf(own.key, ME, { ...keys[1], groupId: OTHER_GROUP })
    group.chain = [group.chain[0], { ...group.chain[1], selfWrapped, previousWrapped: null }]
    expect(await call(add, { ...input, group_id: OTHER_GROUP })).toMatchObject({ ok: true })
    expect(written).toHaveLength(2)
    expect(written[1].entityId).not.toBe(written[0].entityId)
    expect(written[1].opId).not.toBe(written[0].opId)
    expect(written[1].patch).toMatchObject({ groupId: OTHER_GROUP })
  })
})

describe("失敗と、途中で替わる状態", () => {
  it.each(calls)("%s: お知らせを残せなければ書かず、エラーの文は応答に出ない", async (_, tool, args) => {
    noteWrite.mockRejectedValueOnce(new Error("secret-connection-string"))
    const result = await call(tool, inGroup(args))
    expect(result).toMatchObject({ ok: false, code: "interrupted" })
    expect(JSON.stringify(result, (key, value) => (key === "cause" ? undefined : value))).not.toContain("secret")
    expect(push).not.toHaveBeenCalled()
    // 同じ request_id で呼び直すと、書ける
    expect(await call(tool, inGroup(args))).toMatchObject({ ok: true })
  })

  it("1 件を書いて切れ、入れ替え待ちの間に呼び直すと、書けた分を分けて返し、お知らせは増やさない", async () => {
    const input = inGroup({ items: [{ name: "卵" }, { name: "牛乳" }, { name: "豆乳" }] })
    push.mockImplementationOnce(async (_userId, [op]) => {
      records.set(op.opId, "applied")
      written.push(op)
      throw new Error("connection lost")
    })
    expect(await call(add, input)).toMatchObject({ code: "interrupted" })
    group.rotationNeeded = true
    const retried = await call(add, input)
    const failed = { id: expect.any(String), status: "failed", reason: "group_key_changing" }
    expect(retried).toMatchObject({
      ok: false,
      code: "rejected",
      message: expect.stringContaining("新しい request_id"),
      data: { items: [{ id: written[0].entityId, status: "done" }, failed, failed] },
    })
    expectNoSecrets(retried)
    expect(written).toHaveLength(1)
    expect(noteWrite).toHaveBeenCalledOnce()
  })

  it("1 件を消した後に削除の許しがなくなったら、消した分を返し、残りは消さない", async () => {
    const input = inGroup({ items: [{ id: id(1), name: "卵" }, { id: id(2), name: "牛乳" }] })
    push.mockImplementationOnce(async (_userId, [op]) => {
      records.set(op.opId, "applied")
      written.push(op)
      throw new Error("connection lost")
    })
    await call(remove, input)
    group.deleteAllowed = false
    const retried = await call(remove, input)
    expect(retried).toMatchObject({
      ok: false,
      code: "rejected",
      data: {
        items: [
          { id: id(1), status: "done" },
          { id: id(2), status: "failed", reason: "group_delete_off" },
        ],
      },
    })
    expectNoSecrets(retried)
    expect(written).toHaveLength(1)
  })

  it("1 件も書けず理由が途中で替わったら、後の理由がグループのものなら、それだけを返す", async () => {
    const input = (request: string) => inGroup({ items: [{ name: "卵" }, { name: "牛乳" }] }, request)
    const reasons = (first: string, second: string) => {
      const queue = [`rejected:${first}`, `rejected:${second}`]
      decide = () => queue.shift()!
    }
    reasons("E2EE_GROUP_KEY_OUTDATED", "group_unavailable")
    const later = await call(add, input("request-a"))
    expect(later).toMatchObject({ ok: false, code: "group_unavailable" })
    expect(later).not.toHaveProperty("data")
    // 後の理由がグループのものでなければ、項目ごとの結果を返す
    reasons("group_unavailable", "invalid_reference")
    expect(await call(add, input("request-b"))).toMatchObject({
      code: "rejected",
      data: { items: [{ reason: "group_unavailable" }, { reason: "invalid_reference" }] },
    })
  })

  it.each(calls)("%s: 断る応答に、鍵・暗号文・グループの ID・商品の名前を出さない", async (_, tool, args) => {
    for (const reason of ["group_unavailable", "group_delete_off", "E2EE_GROUP_KEY_OUTDATED", "not_found"]) {
      decide = () => `rejected:${reason}`
      const result = await call(tool, inGroup(args, `request-${reason}`))
      expect(result.ok).toBe(false)
      expectNoSecrets(result)
    }
  })

  it("グループのリストの商品が多すぎて確かめられなければ、何も消さず、お知らせも残さない", async () => {
    activeEntries = null
    expect(await call(remove, inGroup({ items: [{ id: id(1), name: "卵" }] }))).toMatchObject({
      code: "active_lists_too_large",
    })
    expect(push).not.toHaveBeenCalled()
    expect(noteWrite).not.toHaveBeenCalled()
  })
})
