import { describe, expect, it } from "vitest"
import { E2EE_COLUMNS, type E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import type { GroupEncryption } from "@/modules/e2ee/domain/groupEncryption"
import { updateGroupSchema } from "@/shared/schemas/group"
import { mergeItemSchema, mergeListItemSchema, mergeListSchema, mergeTagSchema } from "@/shared/schemas/sync"
import { compoundPatchSchemas, createPatchSchemas } from "../pushPatches"
import { ClientTooOldError, assertClientVersion, assertGroupClientVersion, rejectEncryptedColumns } from "../e2eeRules"

const body = Buffer.alloc(40, 7).toString("base64url")
const CURRENT = "AAAAAAAAAAAAAAA1"
const GROUP_VALUE = `e1.g${CURRENT}.${body}`
const OTHER_KEY_VALUE = `e1.gBBBBBBBBBBBBBBB2.${body}`
const PERSONAL_VALUE = `e1.p1.${body}`
const AT = new Date("2026-01-01T00:00:00Z")

const keySet = (over: object = {}) => ({ generation: 1, authKeyHash: "h", migratedAt: null, ...over })
const plain: GroupEncryption = {
  id: "g",
  currentKeyId: null,
  encryptionStartedAt: null,
  migratedAt: null,
  rotationNeededAt: null,
}
const switching: GroupEncryption = { ...plain, currentKeyId: CURRENT, encryptionStartedAt: AT }
const encrypted: GroupEncryption = { ...switching, migratedAt: AT }

describe("個人の行の値の受け付け", () => {
  it.each([
    ["鍵のある利用者", keySet(), "E2EE_KEY_OUTDATED"],
    ["移行済みの利用者", keySet({ migratedAt: new Date() }), "E2EE_KEY_OUTDATED"],
    ["作り直しの後の利用者", keySet({ generation: 2, authKeyHash: null }), "E2EE_KEY_OUTDATED"],
    ["鍵のない利用者", null, "E2EE_NO_KEYS"],
  ])("%sの個人の行には、グループの鍵の値を書けない（#300）", (_, keys, reason) => {
    expect(rejectEncryptedColumns(keys, null, "items", { name: GROUP_VALUE })).toBe(reason)
  })

  it("今までの値の扱いは変わらない", () => {
    expect(rejectEncryptedColumns(keySet(), null, "items", { name: PERSONAL_VALUE, memo: "牛乳" })).toBeNull()
    expect(rejectEncryptedColumns(keySet(), null, "items", { name: PERSONAL_VALUE, memo: null })).toBeNull()
    expect(rejectEncryptedColumns(keySet(), null, "items", {})).toBeNull()
    expect(rejectEncryptedColumns(keySet({ migratedAt: AT }), null, "items", { name: "牛乳" })).toBe(
      "E2EE_PLAINTEXT_REJECTED"
    )
  })
})

describe("見る列（#388）", () => {
  // 実装の一覧からは作らず、ここに書き並べる（一覧から列が消えたら落ちるように）
  const cells = [
    ["items", "name"],
    ["items", "memo"],
    ["tags", "name"],
    ["shopping_lists", "name"],
    ["shopping_lists", "location"],
    ["list_items", "name"],
    ["list_items", "memo"],
    ["groups", "name"],
  ] as const

  it.each(cells)("%s の %s の平文は、どの状態のグループでも移行済みの利用者でも断る", (table, column) => {
    const row: Record<string, unknown> = { id: "x", [column]: "平文" }
    for (const group of [plain, switching, encrypted]) {
      expect(rejectEncryptedColumns(null, group, table, row)).toBe("E2EE_PLAINTEXT_REJECTED")
    }
    expect(rejectEncryptedColumns(keySet({ migratedAt: AT }), null, table, row)).toBe("E2EE_PLAINTEXT_REJECTED")
  })

  it("暗号化する列の名前は、同期の入力のキーと同じ（違うと、平文を見落とす）", () => {
    const { item, tag, list, listItem } = createPatchSchemas
    const inputs = {
      items: [Object.keys(item.shape), Object.keys(mergeItemSchema.shape)],
      tags: [Object.keys(tag.shape), Object.keys(mergeTagSchema.shape)],
      // 購入場所は、作成ではなく完了の操作で送る
      shopping_lists: [
        [...Object.keys(list.shape), ...Object.keys(compoundPatchSchemas.finishShopping.shape)],
        Object.keys(mergeListSchema.shape),
      ],
      list_items: [Object.keys(listItem.shape), Object.keys(mergeListItemSchema.shape)],
      groups: [Object.keys(updateGroupSchema.shape)],
    }
    for (const table of Object.keys(E2EE_COLUMNS) as E2eeTable[]) {
      for (const keys of inputs[table]) expect(keys).toEqual(expect.arrayContaining([...E2EE_COLUMNS[table]]))
    }
  })

  it("暗号化しない列の文字列は見ない", () => {
    const row: Record<string, unknown> = { id: "x", status: "completed", listId: "y", name: GROUP_VALUE }
    for (const [table] of cells) expect(rejectEncryptedColumns(null, encrypted, table, row)).toBeNull()
  })
})

describe("グループの行の値の受け付け（design-migration.md の「グループの状態」）", () => {
  it.each([
    // 平文と切り替え中のグループは、もう作れない。万一残っていても、平文を増やさない（#438）
    ["平文のグループ", plain, "牛乳", "E2EE_PLAINTEXT_REJECTED"],
    ["平文のグループ", plain, GROUP_VALUE, "E2EE_GROUP_KEY_OUTDATED"],
    ["平文のグループ", plain, PERSONAL_VALUE, "E2EE_NOT_ALLOWED_IN_GROUP"],
    ["切り替え中", switching, "牛乳", "E2EE_PLAINTEXT_REJECTED"],
    ["切り替え中", switching, GROUP_VALUE, null],
    ["切り替え中", switching, OTHER_KEY_VALUE, "E2EE_GROUP_KEY_OUTDATED"],
    ["切り替え中", switching, PERSONAL_VALUE, "E2EE_NOT_ALLOWED_IN_GROUP"],
    ["切り替え済み", encrypted, "牛乳", "E2EE_PLAINTEXT_REJECTED"],
    ["切り替え済み", encrypted, GROUP_VALUE, null],
    ["切り替え済み", encrypted, OTHER_KEY_VALUE, "E2EE_GROUP_KEY_OUTDATED"],
    ["切り替え済み", encrypted, PERSONAL_VALUE, "E2EE_NOT_ALLOWED_IN_GROUP"],
    ["切り替え済み（形の崩れた値は平文）", encrypted, "e1.gshort.x", "E2EE_PLAINTEXT_REJECTED"],
  ])("%s: %#", (_, group, value, reason) => {
    // 利用者の個人の鍵の状態には左右されない
    for (const keys of [null, keySet(), keySet({ migratedAt: AT })]) {
      expect(rejectEncryptedColumns(keys, group, "items", { name: undefined, memo: value })).toBe(reason)
      expect(rejectEncryptedColumns(keys, group, "items", { name: value, memo: null })).toBe(reason)
    }
  })

  it("1 つでも書けない値が混ざれば断る", () => {
    expect(rejectEncryptedColumns(keySet(), encrypted, "items", { name: GROUP_VALUE, memo: "メモ" })).toBe(
      "E2EE_PLAINTEXT_REJECTED"
    )
  })

  it("鍵の入れ替えを待っている間は、今の鍵の値も、値のない書き込みも断る", () => {
    for (const group of [plain, switching, encrypted]) {
      const waiting = { ...group, rotationNeededAt: AT }
      for (const row of [{ name: GROUP_VALUE }, { name: "牛乳" }, {}]) {
        expect(rejectEncryptedColumns(keySet(), waiting, "items", row)).toBe("E2EE_GROUP_KEY_OUTDATED")
      }
    }
  })
})

describe("端末の版", () => {
  const keys = (over: object = {}) => ({ encryptionStartedAt: null, groupEncryptedAt: null, ...over })

  it.each([
    ["鍵のない利用者は版 3 から", null, 3],
    ["鍵を準備しただけなら版 3 から", keys(), 3],
    ["個人の暗号化を始めても版 3 から", keys({ encryptionStartedAt: AT }), 3],
    ["暗号化したグループに入ったら版 4 から", keys({ groupEncryptedAt: AT }), 4],
    ["両方なら版 4 から", keys({ encryptionStartedAt: AT, groupEncryptedAt: AT }), 4],
  ])("%s", (_, state, oldest) => {
    expect(() => assertClientVersion(state, oldest)).not.toThrow()
    // 版 3 より前は、利用者によらずルーターが断る（sync.router.test.ts）
    if (oldest > 3) expect(() => assertClientVersion(state, oldest - 1)).toThrow(ClientTooOldError)
  })

  it("グループの行は、グループの状態によらず版 4 から（#438）", () => {
    expect(() => assertGroupClientVersion(3)).toThrow(ClientTooOldError)
    expect(() => assertGroupClientVersion(4)).not.toThrow()
  })
})
