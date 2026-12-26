import { describe, it, expect } from "vitest"
import {
  MERGE_LIMITS,
  REQUEST_LIMITS,
  TEXT_LIMITS,
  isWithinRecordBytes,
  jsonByteLength,
} from "../limits"
import { createPatchSchemas, updatePatchSchemas } from "@/modules/sync/application/pushPatches"
import {
  syncMergeInputSchema,
  syncPullInputSchema,
  syncPushInputSchema,
} from "../sync"

/** n 件の UUID */
const uuids = (n: number) =>
  Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)

/** 商品・リストの商品を書く入力（sync.push のパッチ） */
const createItem = (patch: Record<string, unknown>) => createPatchSchemas.item.safeParse({ name: "牛乳", ...patch })
const updateItem = (patch: Record<string, unknown>) => updatePatchSchemas.item.safeParse(patch)
const createListItem = (patch: Record<string, unknown>) =>
  createPatchSchemas.listItem.safeParse({ listId: uuids(1)[0], name: "牛乳", ...patch })
const WRITES = [
  ["商品の作成", createItem],
  ["商品の更新", updateItem],
  ["リストの商品の作成", createListItem],
] as const

/** sync.push（#62 O4）の操作 */
const pushOperation = (patch: Record<string, unknown> = {}) => ({
  opId: crypto.randomUUID(),
  entity: "item",
  entityId: crypto.randomUUID(),
  type: "update",
  patch,
  clientTime: new Date().toISOString(),
})

const emptyMerge = { items: [], tags: [], lists: [], listItems: [], history: [] }

describe("入力の上限（#72）", () => {
  describe("tagIds", () => {
    it("API のタグ数の上限は merge と同じ値", () => {
      expect(REQUEST_LIMITS.tagIds).toBe(MERGE_LIMITS.tagIdsPerEntity)
    })

    it("上限ちょうどの件数は受け付ける", () => {
      expect(createItem({ tagIds: uuids(REQUEST_LIMITS.tagIds) }).success).toBe(true)
    })

    it.each(WRITES)("%s は上限を超えるタグを拒否する", (_, parse) => {
      expect(parse({ tagIds: uuids(REQUEST_LIMITS.tagIds + 1) }).success).toBe(false)
    })
  })

  describe("tagIds の重なり（#285）", () => {
    const [t, u] = uuids(2)

    it.each(WRITES)("%s は重なった ID を 1 つにし、最初に出た順を保つ", (_, parse) => {
      expect(parse({ tagIds: [u, t, u, t, t] }).data?.tagIds).toEqual([u, t])
    })

    it("重なりを除く前の件数で上限を確かめる（送られた配列の大きさを制限する）", () => {
      const tagIds = [...uuids(REQUEST_LIMITS.tagIds), uuids(1)[0]]
      expect(createItem({ tagIds }).success).toBe(false)
    })

    it("省略したときの既定値は変わらない", () => {
      expect(createItem({}).data?.tagIds).toEqual([])
      expect(updateItem({})).toEqual({ success: true, data: {} })
    })
  })

  describe("quantity", () => {
    it("上限（9999）までは受け付ける", () => {
      expect(TEXT_LIMITS.quantityMax).toBe(9999)
      expect(createItem({ quantity: 9999 }).success).toBe(true)
    })

    it.each(WRITES)("%s は 9999 を超える数量・DB の integer を超える数量・0 以下・小数を拒否する", (_, parse) => {
      for (const quantity of [10000, 2 ** 31, 0, -1, 1.5]) expect(parse({ quantity }).success).toBe(false)
    })
  })

  describe("レコードの大きさ", () => {
    it("上限は 16KB", () => {
      expect(REQUEST_LIMITS.recordBytes).toBe(16 * 1024)
    })

    it("最大級のレコード（日本語のメモ 2000 文字・名前 100 文字・タグ 50 件）を受け付ける", () => {
      const record = {
        id: uuids(1)[0],
        name: "あ".repeat(TEXT_LIMITS.itemName),
        memo: "あ".repeat(TEXT_LIMITS.memo),
        quantity: TEXT_LIMITS.quantityMax,
        tagIds: uuids(MERGE_LIMITS.tagIdsPerEntity),
        purchasedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      }
      expect(isWithinRecordBytes(record)).toBe(true)
    })

    it("JSON で 16KB を超えるレコードを拒否する", () => {
      expect(isWithinRecordBytes({ memo: "a".repeat(REQUEST_LIMITS.recordBytes) })).toBe(false)
    })

    it("マルチバイト文字は UTF-8 のバイト数で数える", () => {
      // 3 バイト × 6000 文字 = 18000 バイト
      expect(isWithinRecordBytes({ memo: "あ".repeat(6000) })).toBe(false)
      expect(jsonByteLength({ memo: "あ" })).toBe('{"memo":""}'.length + 3)
    })

    it("JSON にできない値は上限超えとして扱う", () => {
      expect(isWithinRecordBytes({ n: BigInt(1) })).toBe(false)
    })
  })

  describe("sync.push", () => {
    it("100 件までの操作は受け付ける", () => {
      const operations = Array.from({ length: REQUEST_LIMITS.pushOperations }, () => pushOperation())
      expect(syncPushInputSchema.safeParse({ protocolVersion: 1, operations }).success).toBe(true)
    })

    it("100 件を超える操作を拒否する", () => {
      const operations = Array.from({ length: REQUEST_LIMITS.pushOperations + 1 }, () => pushOperation())
      expect(syncPushInputSchema.safeParse({ protocolVersion: 1, operations }).success).toBe(false)
    })

    it("8KB を超えるパッチを拒否する", () => {
      const operations = [pushOperation({ memo: "a".repeat(REQUEST_LIMITS.recordBytes) })]
      expect(syncPushInputSchema.safeParse({ protocolVersion: 1, operations }).success).toBe(false)
    })

    it("複合操作の上限は、ID 1000 件と 96KB（#298）", () => {
      expect(REQUEST_LIMITS.compoundItemIds).toBe(1000)
      expect(REQUEST_LIMITS.compoundRecordBytes).toBe(96 * 1024)
    })

    it("複合操作のパッチは 16KB を超えても 96KB まで受け付ける（ID 2000 件）", () => {
      const ids = uuids(2 * REQUEST_LIMITS.compoundItemIds)
      const patch = { itemIds: ids.slice(0, 1000), checkedEntryIds: ids.slice(1000) }
      const finish = { ...pushOperation(patch), entity: "list", type: "finishShopping" }
      expect(syncPushInputSchema.safeParse({ protocolVersion: 4, operations: [finish] }).success).toBe(true)
    })

    it("複合操作でも 96KB を超えるパッチを拒否する", () => {
      const revert = {
        ...pushOperation({ x: "a".repeat(REQUEST_LIMITS.compoundRecordBytes) }),
        entity: "list",
        type: "revertHistory",
      }
      expect(syncPushInputSchema.safeParse({ protocolVersion: 4, operations: [revert] }).success).toBe(false)
    })

    it("複合操作でない操作は、今までどおり 16KB を超えると拒否する", () => {
      const operations = [pushOperation({ memo: "a".repeat(REQUEST_LIMITS.recordBytes + 100) })]
      expect(syncPushInputSchema.safeParse({ protocolVersion: 4, operations }).success).toBe(false)
    })
  })

  describe("sync.pull", () => {
    it("上限を超える長さのカーソルを拒否する（#62 O5）", () => {
      const cursor = (n: number) => "a".repeat(n)
      expect(syncPullInputSchema.safeParse({ protocolVersion: 1, cursor: cursor(REQUEST_LIMITS.pullCursor) }).success).toBe(true)
      expect(syncPullInputSchema.safeParse({ protocolVersion: 1, cursor: cursor(REQUEST_LIMITS.pullCursor + 1) }).success).toBe(false)
    })
  })

  describe("sync.merge", () => {
    const counts = Object.entries(MERGE_LIMITS).filter(([key]) => key !== "tagIdsPerEntity")

    it.each(counts)("%s は %i 件までに制限する", (key, max) => {
      const ok = { data: { ...emptyMerge, [key]: Array.from({ length: max }, () => ({})) } }
      const ng = { data: { ...emptyMerge, [key]: Array.from({ length: max + 1 }, () => ({})) } }
      expect(syncMergeInputSchema.safeParse(ok).success).toBe(true)
      expect(syncMergeInputSchema.safeParse(ng).success).toBe(false)
    })
  })
})
