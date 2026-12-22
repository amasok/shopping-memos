// @vitest-environment node
import { describe, expect, it } from "vitest"
import { REQUEST_LIMITS, jsonByteLength } from "../limits"
import { syncPushInputSchema, syncPushOperationSchema } from "../sync"

/** JSON の大きさがちょうど bytes バイトになる patch（{"pad":"xxx"}） */
function patchOfBytes(bytes: number): Record<string, unknown> {
  const base = jsonByteLength({ pad: "" })
  const patch = { pad: "x".repeat(bytes - base) }
  expect(jsonByteLength(patch)).toBe(bytes)
  return patch
}

const op = (type: string, patch: Record<string, unknown>) => ({
  opId: "11111111-1111-4111-8111-111111111111",
  entity: "list",
  entityId: "33333333-3333-4333-8333-333333333333",
  type,
  patch,
  clientTime: "2026-03-01T00:00:00.000Z",
})

describe("sync.push の patch の大きさの境界（#298・攻撃側）", () => {
  const small = REQUEST_LIMITS.recordBytes
  const large = REQUEST_LIMITS.compoundRecordBytes

  it.each(["finishShopping", "revertHistory"])("複合操作 %s は 96KB ちょうどまで受け付け、1 バイト超えると断る", (type) => {
    expect(syncPushOperationSchema.safeParse(op(type, patchOfBytes(large))).success).toBe(true)
    expect(syncPushOperationSchema.safeParse(op(type, patchOfBytes(large + 1))).success).toBe(false)
  })

  it.each(["create", "update", "delete"])("ほかの操作 %s は 16KB ちょうどまで受け付け、1 バイト超えると断る", (type) => {
    expect(syncPushOperationSchema.safeParse(op(type, patchOfBytes(small))).success).toBe(true)
    expect(syncPushOperationSchema.safeParse(op(type, patchOfBytes(small + 1))).success).toBe(false)
  })

  it("複合でない操作は、複合の上限 (96KB) の大きさでも断る", () => {
    expect(syncPushOperationSchema.safeParse(op("update", patchOfBytes(large))).success).toBe(false)
  })

  it("複合操作は、ほかの操作の上限 (16KB) を超えていても受け付ける", () => {
    expect(syncPushOperationSchema.safeParse(op("finishShopping", patchOfBytes(small + 1))).success).toBe(true)
  })

  it.each(["item", "tag", "listItem"])("リスト以外 (%s) への複合操作は、16KB を超えると断る（操作の記録に大きな patch を残さない）", (entity) => {
    for (const type of ["finishShopping", "revertHistory"]) {
      expect(syncPushOperationSchema.safeParse({ ...op(type, patchOfBytes(small)), entity }).success).toBe(true)
      expect(syncPushOperationSchema.safeParse({ ...op(type, patchOfBytes(small + 1)), entity }).success).toBe(false)
    }
  })

  it("マルチバイトの文字は文字数ではなくバイトで数える", () => {
    const patch = { pad: "あ".repeat(Math.ceil(small / 3)) }
    expect(jsonByteLength(patch)).toBeGreaterThan(small)
    expect(syncPushOperationSchema.safeParse(op("update", patch)).success).toBe(false)
  })

  it("patch がなくても複合操作の入力の検証は通る（中身はサービスが rejected にする）", () => {
    const noPatch: Record<string, unknown> = op("finishShopping", {})
    delete noPatch.patch
    expect(syncPushOperationSchema.safeParse(noPatch).success).toBe(true)
  })

  it("1000 件ずつの itemIds と checkedEntryIds の最大の patch は 96KB に収まる", () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)
    const patch = { location: "店", itemIds: ids, checkedEntryIds: ids }
    expect(jsonByteLength(patch)).toBeLessThanOrEqual(large)
    expect(syncPushOperationSchema.safeParse(op("finishShopping", patch)).success).toBe(true)
  })

  it("入力全体でも、複合操作の大きな patch を受け付ける", () => {
    const parsed = syncPushInputSchema.safeParse({
      protocolVersion: 2,
      operations: [op("finishShopping", patchOfBytes(large))],
    })
    expect(parsed.success).toBe(true)
  })
})
