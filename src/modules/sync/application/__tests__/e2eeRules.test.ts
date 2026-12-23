import { describe, expect, it } from "vitest"
import type { GroupEncryption } from "@/modules/e2ee/domain/groupEncryption"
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
    expect(rejectEncryptedColumns(keys, null, [GROUP_VALUE])).toBe(reason)
  })

  it("今までの値の扱いは変わらない", () => {
    expect(rejectEncryptedColumns(keySet(), null, [PERSONAL_VALUE, "牛乳", null, undefined])).toBeNull()
    expect(rejectEncryptedColumns(keySet({ migratedAt: AT }), null, ["牛乳"])).toBe("E2EE_PLAINTEXT_REJECTED")
  })
})

describe("グループの行の値の受け付け（design-migration.md の「グループの状態」）", () => {
  it.each([
    ["平文のグループ", plain, "牛乳", null],
    ["平文のグループ", plain, GROUP_VALUE, "E2EE_NOT_ALLOWED_IN_GROUP"],
    ["平文のグループ", plain, PERSONAL_VALUE, "E2EE_NOT_ALLOWED_IN_GROUP"],
    ["切り替え中", switching, "牛乳", null],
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
      expect(rejectEncryptedColumns(keys, group, [undefined, value, null])).toBe(reason)
    }
  })

  it("1 つでも書けない値が混ざれば断る", () => {
    expect(rejectEncryptedColumns(keySet(), encrypted, [GROUP_VALUE, "メモ"])).toBe("E2EE_PLAINTEXT_REJECTED")
  })

  it("鍵の入れ替えを待っている間は、今の鍵の値も、値のない書き込みも断る", () => {
    for (const group of [switching, encrypted]) {
      const waiting = { ...group, rotationNeededAt: AT }
      for (const values of [[GROUP_VALUE], ["牛乳"], []]) {
        expect(rejectEncryptedColumns(keySet(), waiting, values)).toBe("E2EE_GROUP_KEY_OUTDATED")
      }
    }
  })
})

describe("端末の版", () => {
  const keys = (over: object = {}) => ({ encryptionStartedAt: null, groupEncryptedAt: null, ...over })

  it.each([
    ["鍵のない利用者は版 2 から", null, 2],
    ["鍵を準備しただけなら版 2 から", keys(), 2],
    ["個人の暗号化を始めたら版 3 から", keys({ encryptionStartedAt: AT }), 3],
    ["暗号化したグループに入ったら版 4 から", keys({ groupEncryptedAt: AT }), 4],
    ["両方なら版 4 から", keys({ encryptionStartedAt: AT, groupEncryptedAt: AT }), 4],
  ])("%s", (_, state, oldest) => {
    expect(() => assertClientVersion(state, oldest)).not.toThrow()
    if (oldest > 2) expect(() => assertClientVersion(state, oldest - 1)).toThrow(ClientTooOldError)
  })

  it("切り替えの始まったグループは版 4 から、平文のグループは今のまま", () => {
    expect(() => assertGroupClientVersion(plain, 2)).not.toThrow()
    for (const group of [switching, encrypted]) {
      expect(() => assertGroupClientVersion(group, 3)).toThrow(ClientTooOldError)
      expect(() => assertGroupClientVersion(group, 4)).not.toThrow()
    }
  })
})
