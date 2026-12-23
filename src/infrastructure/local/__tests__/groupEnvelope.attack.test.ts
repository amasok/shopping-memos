// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { sealRecord, UNREADABLE_TEXT } from "@/modules/e2ee/application/client/recordCipher"
import { encryptValue, generateDataKey, importAesKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { isPersonalEnvelope, parseE1Envelope } from "@/shared/schemas/e2ee"
import { sealQueue } from "../../sync/personalValues"
import { createItem, updateItem } from "../catalogRepository"
import { createClock } from "../clock"
import type { LocalStore } from "../repository"
import { openPersonalRows, openRows, WritePlan } from "../rowCipher"

/** 端末の書き込みと読み出しで、グループの鍵の値（`e1.g`）が個人の行に入らないこと（#300 の 1.2） */

const NOW = new Date("2026-12-22T10:00:00.000Z")
const ITEM = "00000000-0000-4000-8000-000000000001"
const KEY_ID = "AAAAAAAAAAAAAAA1"

let database: ShoppingMemosDB
let key: ValueKey
let groupValue: string

const store = (): LocalStore => ({
  db: database,
  clock: createClock(0, () => NOW.getTime()),
  queue: true,
  sealingKey: () => key,
  openKey: () => key,
})
const row = (name: string) => ({ id: ITEM, name, quantity: 1, tagIds: [], createdAt: NOW, updatedAt: NOW })

beforeEach(async () => {
  database = new ShoppingMemosDB(`group-envelope-${crypto.randomUUID()}`)
  key = { version: 1, key: await importAesKey(generateDataKey()) }
  // 個人の鍵と同じ中身の鍵で作る（範囲の確かめがなければ解けてしまう形）
  groupValue = await encryptValue({ keyId: KEY_ID, key: key.key }, { table: "items", column: "name", rowId: ITEM }, "秘密")
})
afterEach(async () => {
  await database.delete()
})

describe("読み出し", () => {
  it("個人の行の e1.g の値は、同じ中身の鍵があっても解かない", async () => {
    const reader = { db: database, queue: true, openKey: () => key }
    const [opened] = await openRows(reader, "items", [row(groupValue)])
    expect(opened.name).toBe(UNREADABLE_TEXT)
    const [copied] = await openPersonalRows(key, "items", [row(groupValue)])
    expect(copied.name).toBe(UNREADABLE_TEXT)
  })
})

describe("書き込み", () => {
  it("WritePlan は e1.g の値をそのまま通さない（仮の値で取り消し、個人の鍵で包み直す）", async () => {
    const plan = new WritePlan()
    let attempts = 0
    const written = await plan.run(async () => {
      attempts++
      const values = plan.seal(key, "items", ITEM, { name: groupValue })
      expect(values.name).not.toBe(groupValue)
      plan.assertSealed()
      return values
    })
    expect(attempts).toBe(2)
    expect(isPersonalEnvelope(written.name)).toBe(true)
  })

  it("sealRecord と sealQueue の後に、個人の操作に e1.g の値は残らない", async () => {
    const sealed = await sealRecord(key, "items", ITEM, { name: groupValue, memo: groupValue })
    expect([sealed.name, sealed.memo].map((v) => parseE1Envelope(v)?.scope)).toEqual(["personal", "personal"])

    const op = {
      id: crypto.randomUUID(), seq: 1, entity: "item", entityId: ITEM, type: "create",
      patch: { name: groupValue, quantity: 1 }, clientTime: NOW.toISOString(), status: "pending", retryCount: 0,
      createdAt: NOW,
    } as SyncQueueItem
    await database.syncQueue.add(op)
    await sealQueue(database, key)
    const patch = (await database.syncQueue.get(op.id))!.patch!
    expect(parseE1Envelope(String(patch.name))?.scope).toBe("personal")
  })

  it.each(["name", "memo"] as const)("画面の書き込みは、%s に e1.g の形の値を受け付けない", async (column) => {
    await expect(createItem(store(), { name: "牛乳", quantity: 1, tagIds: [], [column]: groupValue })).rejects.toThrow()
    expect(await database.items.count()).toBe(0)
    const item = await createItem(store(), { name: "牛乳", quantity: 1, tagIds: [] })
    const before = await database.items.get(item.id)
    await expect(updateItem(store(), { id: item.id, [column]: groupValue })).rejects.toThrow()
    expect(await database.items.get(item.id)).toEqual(before)
    const queued = JSON.stringify(await database.syncQueue.toArray())
    expect(queued).not.toContain("e1.g")
  })
})
