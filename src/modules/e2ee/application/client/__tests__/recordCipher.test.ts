// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest"
import { forceKind } from "@/test/forceKind"
import { encryptValue, generateDataKey, importAesKey, type GroupDataKey, type ValueKey } from "../../../domain/crypto"
import { hasPlaintext, openRecord, sealRecord, UNREADABLE_TEXT } from "../recordCipher"

const ITEM = "00000000-0000-4000-8000-000000000001"
const OTHER = "00000000-0000-4000-8000-000000000002"
let key: ValueKey

beforeAll(async () => {
  key = { version: 1, key: await importAesKey(generateDataKey()) }
})

describe("sealRecord", () => {
  it("暗号化する列だけを e1 にし、解くと元に戻る", async () => {
    const values = { name: "牛乳", memo: "", quantity: 2, tagIds: ["t"] }
    const sealed = await sealRecord(key, "items", ITEM, values)
    expect(sealed).toMatchObject({ quantity: 2, tagIds: ["t"] })
    expect(sealed.name).toMatch(/^e1\.p1\./)
    expect(sealed.memo).toMatch(/^e1\.p1\./)
    expect(await openRecord(key, "items", ITEM, sealed, false)).toEqual(values)
  })

  it("値のない列は変えず、もう e1 の値は暗号化し直さない", async () => {
    const sealed = await sealRecord(key, "shopping_lists", ITEM, { name: "週末", location: null })
    expect(sealed.location).toBeNull()
    expect(await sealRecord(key, "shopping_lists", ITEM, sealed)).toEqual(sealed)
  })

  it("e1. で始まるだけの昔の名前は、平文として暗号化する", async () => {
    const sealed = await sealRecord(key, "tags", ITEM, { name: "e1.メモ" })
    expect(hasPlaintext("tags", { name: "e1.メモ" })).toBe(true)
    expect(hasPlaintext("tags", sealed)).toBe(false)
    expect((await openRecord(key, "tags", ITEM, sealed, false)).name).toBe("e1.メモ")
  })
})

describe("openRecord", () => {
  it("別の行の暗号文に付け替えられた値は解けない", async () => {
    const name = await encryptValue(key, { table: "items", column: "name", rowId: ITEM }, "牛乳")
    expect((await openRecord(key, "items", OTHER, { name }, false)).name).toBe(UNREADABLE_TEXT)
  })

  it("個人の行に来たグループの鍵の値（e1.g）は、個人の鍵で解かずに「（読めない値）」にする（#300）", async () => {
    const cell = { table: "items", column: "name", rowId: ITEM } as const
    const name = await encryptValue({ keyId: "AAAAAAAAAAAAAAA1", key: forceKind<GroupDataKey>(key.key) }, cell, "薬")
    expect(name).toMatch(/^e1\.g/)
    expect((await openRecord(key, "items", ITEM, { name }, false)).name).toBe(UNREADABLE_TEXT)
    expect((await openRecord(key, "items", ITEM, { name }, true)).name).toBe(UNREADABLE_TEXT)
  })

  it("平文は、断る指定（移行済み）のときだけ「（読めない値）」にする", async () => {
    expect((await openRecord(key, "items", ITEM, { name: "牛乳", memo: null }, false))).toEqual({ name: "牛乳", memo: null })
    expect((await openRecord(key, "items", ITEM, { name: "牛乳", memo: null }, true))).toEqual({ name: UNREADABLE_TEXT, memo: null })
  })
})
