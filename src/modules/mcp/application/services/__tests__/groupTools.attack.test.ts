// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  encryptValue,
  generateGroupKey,
  importGroupValueKey,
  openChain,
  wrapForSelf,
  wrapPreviousKey,
  type GroupKey,
  type McpRequestKey,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import { groupValue } from "@/test/groupKeyDevice"
import { newRequestKey, newValueKey } from "@/test/valueKey"
import type { McpGroupChain, McpGroupList } from "../../../domain/repositories/McpGroupReader"
import type { McpItemPage, McpItemQuery } from "../../../domain/repositories/McpItemReader"
import { createListGroupsTool } from "../listGroupsTool"
import { createListItemsTool } from "../listItemsTool"

// 本物のまま、呼ばれたことと、開いた鍵の後始末を見る
vi.mock("@/modules/e2ee/domain/crypto", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/modules/e2ee/domain/crypto")>()
  return {
    ...original,
    openChain: vi.fn(original.openChain),
    importGroupValueKey: vi.fn(original.importGroupValueKey),
  }
})

/** グループを選ぶ道具（#428 の段階 2）に、サーバーの DB が壊れた鎖や別の鍵の値を返してくる場合 */
const ME = "me"
const GROUP = "33333333-3333-4333-8333-333333333333"
const OTHER_GROUP = "44444444-4444-4444-8444-444444444444"
const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`

let own: ValueKey
let page: McpItemPage
let list: McpGroupList
const openedOwn = vi.fn()
/** 本物の reader と同じに、after より後の行を limit 件まで返し、メモは求められたときだけ返す */
const read = vi.fn(async (_userId: string, { after, limit, includeMemo }: McpItemQuery) => {
  const from = after ? page.rows.findIndex((row) => row.id === after.id) + 1 : 0
  const rows = page.rows.slice(from, from + limit)
  return { ...page, rows: includeMemo ? rows : rows.map((row) => ({ ...row, memo: null })) }
})
const context = {
  userId: ME,
  tokenId: "token",
  keyGeneration: 1,
  async withDataKey<T>(work: (key: ValueKey, requestKey: McpRequestKey) => Promise<T>) {
    openedOwn()
    return work(own, await newRequestKey())
  },
}
const itemsTool = createListItemsTool({ read }).withGroups!
const groupsTool = createListGroupsTool({ readGroups: async () => list })

const cell = (table: E2eeCell["table"], rowId: string, column = "name") => ({ table, column, rowId }) as E2eeCell
const newKeys = (groupId: string, versions: number) =>
  Array.from({ length: versions }, (_, i) => generateGroupKey(groupId, i + 1))

/** 本人の包みは、一番新しい鍵だけにある */
async function chainOf(keys: GroupKey[], userId = ME): Promise<McpGroupChain["chain"]> {
  return Promise.all(
    keys.map(async (key, i) => ({
      keyId: key.keyId,
      version: key.version,
      previousWrapped: i > 0 ? await wrapPreviousKey(key, keys[i - 1]) : null,
      selfWrapped: i === keys.length - 1 ? await wrapForSelf(own.key, userId, key) : null,
    }))
  )
}
const groupOf = (keys: GroupKey[], chain: McpGroupChain["chain"]): McpGroupChain => ({
  groupId: GROUP,
  currentKeyId: keys[keys.length - 1].keyId,
  chain,
})
const itemRow = async (n: number, key: GroupKey, name: string) => ({
  id: id(n),
  at: String(1000 - n),
  name: await groupValue(key, cell("items", id(n)), name),
  quantity: 1,
  memo: null as string | null,
  purchased: false,
})
const rowsFor = (keys: GroupKey[]) => Promise.all(keys.map((key, i) => itemRow(i + 1, key, `版${i + 1}`)))

async function listed(input: Record<string, unknown> = {}) {
  const result = await itemsTool.run({ group_id: GROUP, ...input }, context)
  if (!result.ok) throw new Error(result.code)
  const data = result.data as {
    items: { id: string; name: string; memo?: string; tags: { name: string | null }[]; in_active_list: boolean }[]
    unreadable_count: number
    next_cursor: string | null
  }
  return { ...data, names: data.items.map(({ name }) => name) }
}
const openedKeys = async () => (await Promise.all(vi.mocked(openChain).mock.results.map(({ value }) => value))).flat() as GroupKey[]
const expectWiped = async () => {
  for (const { raw } of await openedKeys()) expect(raw.every((byte) => byte === 0)).toBe(true)
}

beforeEach(async () => {
  vi.clearAllMocks()
  own = await newValueKey()
  page = { generation: 1, migrated: true, group: null, rows: [], tags: [], activeEntries: [] }
  list = { generation: 1, migrated: true, groups: [], unavailableCount: 0 }
})

describe("今の鍵を開けないグループ", () => {
  /** 前の版の包みは開けるが、今の鍵の包みは使えない */
  async function onlyOldOpens(currentWrap: (keys: GroupKey[]) => Promise<string>) {
    const keys = newKeys(GROUP, 2)
    const chain = [
      { ...(await chainOf(keys))[0], selfWrapped: await wrapForSelf(own.key, ME, keys[0]) },
      { ...(await chainOf(keys))[1], selfWrapped: await currentWrap(keys) },
    ]
    return { keys, group: groupOf(keys, chain) }
  }

  it.each<[string, (keys: GroupKey[]) => Promise<string>]>([
    ["壊れた包み", async () => "壊れた包み"],
    ["別の利用者あての包み", async ([, current]) => wrapForSelf(own.key, "someone-else", current)],
    ["同じ版の別の鍵の包み", async () => wrapForSelf(own.key, ME, generateGroupKey(GROUP, 2))],
  ])("今の鍵の%sなら、前の版が開けても、商品も名前も返さない", async (_, currentWrap) => {
    const { keys, group } = await onlyOldOpens(currentWrap)
    page = { ...page, group, rows: [await itemRow(1, keys[0], "ひみつの商品")] }
    list.groups = [{ ...group, name: await groupValue(keys[0], cell("groups", GROUP), "ひみつの家") }]

    const items = await itemsTool.run({ group_id: GROUP }, context)
    expect(items).toMatchObject({ ok: false, code: "group_key_waiting" })
    const groups = await groupsTool.run({}, context)
    expect(groups).toEqual({
      ok: true,
      data: { groups: [], unavailable: { group_unavailable: 0, group_key_waiting: 1 } },
    })
    const answered = JSON.stringify([items, groups])
    for (const secret of ["ひみつ", GROUP, ...keys.map(({ keyId }) => keyId)]) expect(answered).not.toContain(secret)
    await expectWiped()
  })

  it("currentKeyId がなければ、どの鍵も開かない", async () => {
    const keys = newKeys(GROUP, 1)
    const group = { ...groupOf(keys, await chainOf(keys)), currentKeyId: null }
    page = { ...page, group, rows: await rowsFor(keys) }
    list.groups = [{ ...group, name: await groupValue(keys[0], cell("groups", GROUP), "わが家") }]

    expect(await itemsTool.run({ group_id: GROUP }, context)).toMatchObject({ code: "group_key_waiting" })
    expect(await groupsTool.run({}, context)).toMatchObject({
      data: { groups: [], unavailable: { group_key_waiting: 1 } },
    })
    expect(openedOwn).not.toHaveBeenCalled()
    expect(openChain).not.toHaveBeenCalled()
  })

  it("別のグループの鍵の包みを、選んだグループのものとして渡されても開かない", async () => {
    const keys = newKeys(OTHER_GROUP, 1)
    page = { ...page, group: groupOf(keys, await chainOf(keys)), rows: await rowsFor(keys) }
    expect(await itemsTool.run({ group_id: GROUP }, context)).toMatchObject({ code: "group_key_waiting" })
  })
})

describe("壊れた鎖と偽の段", () => {
  it("同じ版に偽の段が混ざっていても、本物の鎖で読み、偽の鍵の商品は読まない", async () => {
    const keys = newKeys(GROUP, 3)
    const fakes = newKeys(GROUP, 3)
    const fakeChain = (await chainOf(fakes)).map((link) => ({ ...link, selfWrapped: link.version === 3 ? "偽" : null }))
    const chain = await chainOf(keys)
    // 偽の段を、本物の前と後ろの両方に置く
    page = {
      ...page,
      group: groupOf(keys, [...fakeChain, ...chain, ...fakeChain]),
      rows: [...(await rowsFor(keys)), await itemRow(4, fakes[0], "偽の商品"), await itemRow(5, fakes[2], "偽の商品")],
    }
    expect(await listed()).toMatchObject({ names: ["版1", "版2", "版3"], unreadable_count: 2 })
    await expectWiped()
  })

  it.each<[string, (chain: McpGroupChain["chain"]) => McpGroupChain["chain"]]>([
    ["版が抜けている", (chain) => chain.filter(({ version }) => version !== 2)],
    [
      "前の鍵の包みが壊れている",
      (chain) => chain.map((link) => (link.version === 3 ? { ...link, previousWrapped: "壊れた包み" } : link)),
    ],
  ])("%s鎖では、開けた版の商品だけを返し、残りは数だけを返す", async (_, breakChain) => {
    const keys = newKeys(GROUP, 3)
    page = { ...page, group: groupOf(keys, breakChain(await chainOf(keys))), rows: await rowsFor(keys) }
    const result = await listed()
    expect(result).toMatchObject({ names: ["版3"], unreadable_count: 2 })
    expect(JSON.stringify(result)).not.toContain("e1.")
    await expectWiped()
  })

  it("鍵の ID が同じでも中身の違う鍵の値は読まない", async () => {
    const keys = newKeys(GROUP, 1)
    const twin = { ...generateGroupKey(OTHER_GROUP, 1), keyId: keys[0].keyId }
    page = {
      ...page,
      group: groupOf(keys, await chainOf(keys)),
      rows: [await itemRow(1, keys[0], "牛乳"), await itemRow(2, twin, "よその商品")],
    }
    expect(await listed()).toMatchObject({ names: ["牛乳"], unreadable_count: 1 })
  })

  it("鎖にない鍵の ID の名前は null にして、今の鍵だけを開く", async () => {
    const keys = newKeys(GROUP, 3)
    const name = await groupValue(generateGroupKey(GROUP, 1), cell("groups", GROUP), "偽の名前")
    list.groups = [{ ...groupOf(keys, await chainOf(keys)), name }]
    expect(await groupsTool.run({}, context)).toMatchObject({ data: { groups: [{ id: GROUP, name: null }] } })
    expect((await openedKeys()).map(({ version }) => version)).toEqual([3])
  })
})

describe("グループの中のメモ・タグ・リスト・探す・続き", () => {
  it("個人の鍵や別のグループの鍵のメモ・タグ・リストの名前は、解かずに落とす", async () => {
    const keys = newKeys(GROUP, 1)
    const other = generateGroupKey(OTHER_GROUP, 1)
    page = {
      ...page,
      group: groupOf(keys, await chainOf(keys)),
      rows: [
        {
          ...(await itemRow(1, keys[0], "牛乳")),
          memo: await encryptValue(own, cell("items", id(1), "memo"), "個人のメモ"),
        },
      ],
      tags: [{ itemId: id(1), id: id(11), name: await groupValue(other, cell("tags", id(11)), "よそのタグ") }],
      activeEntries: [{ id: id(21), name: await groupValue(other, cell("list_items", id(21)), "牛乳") }],
    }
    const withMemo = await listed({ include_memo: true })
    expect(withMemo).toMatchObject({ items: [], unreadable_count: 1 })
    expect(JSON.stringify(withMemo)).not.toMatch(/個人のメモ|よその/)

    const withoutMemo = await listed()
    expect(withoutMemo.items).toEqual([expect.objectContaining({ tags: [{ id: id(11), name: null }], in_active_list: false })])
    expect(withoutMemo.items[0]).not.toHaveProperty("memo")
  })

  it("探すと続きは、グループの鍵で解いた名前で、同じグループの行を重なりと抜けなしで返す", async () => {
    const keys = newKeys(GROUP, 2)
    const other = generateGroupKey(OTHER_GROUP, 1)
    page = {
      ...page,
      group: groupOf(keys, await chainOf(keys)),
      rows: [
        await itemRow(1, keys[1], "牛乳"),
        await itemRow(2, keys[1], "卵"),
        await itemRow(3, other, "よその豆乳"),
        await itemRow(4, keys[0], "豆乳"),
        await itemRow(5, keys[0], "乳酸菌"),
      ],
    }
    const found: string[] = []
    let unreadable = 0
    let cursor: string | null = null
    for (let calls = 0; calls < page.rows.length; calls++) {
      const result: Awaited<ReturnType<typeof listed>> = await listed({ query: "乳", limit: 1, ...(cursor && { cursor }) })
      found.push(...result.names)
      unreadable += result.unreadable_count
      cursor = result.next_cursor
      if (!cursor) break
    }
    expect(cursor).toBeNull()
    expect(found).toEqual(["牛乳", "豆乳", "乳酸菌"])
    expect(unreadable).toBe(1)
    expect(read.mock.calls.every(([userId, { groupId }]) => userId === ME && groupId === GROUP)).toBe(true)
    await expectWiped()
  })
})

describe("list_groups の後始末", () => {
  it("1 つのグループで失敗しても、開いた鍵は全部 0 で消し、エラーに鍵の ID を入れない", async () => {
    const [homeKeys, otherKeys] = [newKeys(GROUP, 2), newKeys(OTHER_GROUP, 2)]
    const home = groupOf(homeKeys, await chainOf(homeKeys))
    const others = { ...groupOf(otherKeys, await chainOf(otherKeys)), groupId: OTHER_GROUP }
    list.groups = [
      { ...home, name: await groupValue(homeKeys[1], cell("groups", GROUP), "わが家") },
      { ...others, name: await groupValue(otherKeys[1], cell("groups", OTHER_GROUP), "実家") },
    ]
    vi.mocked(importGroupValueKey).mockRejectedValueOnce(new Error("失敗"))
    await expect(groupsTool.run({}, context)).rejects.toThrow(/^失敗$/)
    // 失敗しなかった方のグループは、後から開き終わる。名前を解くのに要る版は、どちらも今の版だけ
    await vi.waitFor(async () => {
      expect(await openedKeys()).toHaveLength(2)
      await expectWiped()
    })
  })
})
