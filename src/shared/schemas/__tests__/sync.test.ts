import { describe, it, expect } from "vitest"
import {
  syncPushInputSchema,
  syncPullInputSchema,
  syncMergeInputSchema,
} from "../sync"

describe("同期スキーマ", () => {
  describe("syncPushInputSchema（#62 O4）", () => {
    const op = {
      opId: "123e4567-e89b-12d3-a456-426614174000",
      entity: "item",
      entityId: "123e4567-e89b-12d3-a456-426614174001",
      type: "update",
      patch: { name: "テスト" },
      fieldTimes: { name: "2026-11-17T05:00:00.000Z" },
      clientTime: "2026-11-17T05:00:00.000+09:00",
    }

    it("protocolVersion と操作を受け入れる（時刻はタイムゾーン付きの ISO も可）", () => {
      const result = syncPushInputSchema.parse({ protocolVersion: 1, operations: [op] })
      expect(result.operations[0].opId).toBe(op.opId)
      expect(syncPushInputSchema.parse({ protocolVersion: 1, operations: [] }).operations).toEqual([])
    })

    it("protocolVersion がない、opId が uuid でない、時刻が ISO でない入力は拒否する", () => {
      expect(syncPushInputSchema.safeParse({ operations: [op] }).success).toBe(false)
      expect(syncPushInputSchema.safeParse({ protocolVersion: 1, operations: [{ ...op, opId: "x" }] }).success).toBe(false)
      expect(
        syncPushInputSchema.safeParse({ protocolVersion: 1, operations: [{ ...op, clientTime: "yesterday" }] }).success
      ).toBe(false)
      expect(
        syncPushInputSchema.safeParse({ protocolVersion: 1, operations: [{ ...op, fieldTimes: { name: "x" } }] }).success
      ).toBe(false)
    })

    it("history エンティティと未知の操作の種類は受け付けない", () => {
      expect(syncPushInputSchema.safeParse({ protocolVersion: 1, operations: [{ ...op, entity: "history" }] }).success).toBe(false)
      expect(syncPushInputSchema.safeParse({ protocolVersion: 1, operations: [{ ...op, type: "upsert" }] }).success).toBe(false)
    })

    it("操作は 100 件まで", () => {
      const ops = (n: number) => Array.from({ length: n }, () => op)
      expect(syncPushInputSchema.safeParse({ protocolVersion: 1, operations: ops(100) }).success).toBe(true)
      expect(syncPushInputSchema.safeParse({ protocolVersion: 1, operations: ops(101) }).success).toBe(false)
    })
  })

  describe("syncPullInputSchema（#62 O5）", () => {
    it("protocolVersion は必須で、カーソルは省略できる", () => {
      expect(syncPullInputSchema.safeParse({ protocolVersion: 1 }).success).toBe(true)
      expect(syncPullInputSchema.safeParse({ cursor: "abc" }).success).toBe(false)
      expect(syncPullInputSchema.safeParse({}).success).toBe(false)
    })
  })

  describe("syncMergeInputSchema", () => {
    const validInput = {
      data: {
        items: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            name: "テスト",
            quantity: 1,
            tagIds: [],
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        tags: [],
        lists: [],
        listItems: [],
        history: [],
      },
    }

    it("有効なマージ入力を受け入れる", () => {
      const result = syncMergeInputSchema.parse(validInput)
      expect(result.data.items.length).toBe(1)
    })

    it("すべてのエンティティが必須", () => {
      const invalidInput = {
        data: {
          items: [],
          // tags, lists, listItems, history が不足
        },
      }
      expect(() => syncMergeInputSchema.parse(invalidInput)).toThrow()
    })
  })
})
