// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { getMeta, setMeta } from "@/lib/db/meta"
import { encryptValue, generateDataKey, importAesKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import {
  UNKNOWN_REASON_TEXT,
  describeFailureReason,
  describeOperation,
  discardFailedOperation,
  listFailedOperations,
} from "../failedOperations"

const TIME = "2026-12-01T00:00:00.000Z"
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

let db: ShoppingMemosDB

function op(n: number, overrides: Partial<SyncQueueItem> = {}): SyncQueueItem {
  return {
    id: uuid(n),
    seq: n,
    entity: "item",
    entityId: uuid(1000 + n),
    type: "update",
    clientTime: TIME,
    retryCount: 0,
    status: "pending",
    ...overrides,
  }
}

const item = (id: string, name: string) => ({ id, name, quantity: 1, tagIds: [], createdAt: new Date(0), updatedAt: new Date(0) })

beforeEach(() => {
  db = new ShoppingMemosDB(`failed-ops-test-${crypto.randomUUID()}`)
})

afterEach(async () => {
  await db.delete()
})

describe("describeFailureReason", () => {
  it.each([
    ["forbidden", "権限がありません"],
    ["not_found", "ほかの端末で削除されています"],
    ["deleted", "ほかの端末で削除されています"],
    ["rejected:not_found", "ほかの端末で削除されています"],
    ["list_completed", "買い物が完了したリストです"],
    ["already_completed", "買い物が完了したリストです"],
    ["invalid_reference", "関係するデータが見つかりません"],
    ["invalid_patch", "内容が正しくありません"],
    ["invalid_input", "内容が正しくありません"],
  ])("%s を「%s」にする", (lastError, text) => {
    expect(describeFailureReason(lastError)).toBe(text)
  })

  it("理由がわからない拒否は一般の文言にする（文字列そのものは出さない）", () => {
    expect(describeFailureReason("something_new")).toBe(UNKNOWN_REASON_TEXT)
    expect(describeFailureReason("<img src=x onerror=alert(1)>")).toBe("サーバーが受け付けませんでした")
    expect(describeFailureReason("rejected")).toBe(UNKNOWN_REASON_TEXT)
    expect(describeFailureReason("toString")).toBe(UNKNOWN_REASON_TEXT)
    expect(describeFailureReason("id_conflict")).toBe(UNKNOWN_REASON_TEXT)
    expect(describeFailureReason("rejected:op_conflict")).toBe(UNKNOWN_REASON_TEXT)
    expect(describeFailureReason(undefined)).toBe(UNKNOWN_REASON_TEXT)
  })
})

describe("describeOperation", () => {
  it.each([
    ["create", "牛乳 を追加"],
    ["update", "牛乳 を変更"],
    ["delete", "牛乳 を削除"],
    ["finishShopping", "牛乳 の買い物の完了"],
    ["revertHistory", "牛乳 の取り消し"],
  ] as const)("%s は「%s」", async (type, label) => {
    expect(await describeOperation(op(1, { type, patch: { name: "牛乳" } }))).toBe(label)
  })

  it("パッチに名前がなければ端末の行の名前、それもなければ（名前なし）", async () => {
    expect(await describeOperation(op(1, { patch: { quantity: 2 } }), "卵")).toBe("卵 を変更")
    expect(await describeOperation(op(1, { type: "delete" }))).toBe("（名前なし） を削除")
  })

  it("リストの商品のチェックだけの更新は「のチェック」", async () => {
    expect(await describeOperation(op(1, { entity: "listItem", patch: { checked: true } }), "パン")).toBe("パン のチェック")
    expect(await describeOperation(op(1, { entity: "listItem", patch: { checked: true, name: "パン" } }))).toBe("パン を変更")
  })
})

describe("暗号化した名前（#299 の 3.4）", () => {
  const newKey = async (version = 1): Promise<ValueKey> => ({ version, key: await importAesKey(generateDataKey()) })

  it.each([
    ["item", "items"],
    ["tag", "tags"],
    ["list", "shopping_lists"],
    ["listItem", "list_items"],
  ] as const)("%s の e1 の名前は、鍵が開いていれば解いて出す", async (entity, table) => {
    const key = await newKey()
    const name = await encryptValue(key, { table, column: "name", rowId: uuid(1001) }, "牛乳")
    await db.syncQueue.add(op(1, { entity, type: "create", status: "failed", patch: { name }, lastError: "forbidden" }))
    expect(await listFailedOperations(db, key)).toEqual([{ opId: uuid(1), label: "牛乳 を追加", reason: "権限がありません" }])
  })

  it("鍵が閉じている・世代が違う・別の行の値・壊れた値は「（読めない値）」になり、e1 の文字列は出ない", async () => {
    const key = await newKey()
    const name = await encryptValue(key, { table: "items", column: "name", rowId: uuid(1001) }, "牛乳")
    await db.syncQueue.bulkAdd([
      op(1, { type: "create", status: "failed", patch: { name } }),
      op(2, { type: "create", status: "failed", patch: { name } }),
      op(3, { type: "create", status: "failed", patch: { name: "e1.壊れた値" } }),
    ])
    const labels = async (k: ValueKey | null) => (await listFailedOperations(db, k)).map((view) => view.label)
    const unreadable = "（読めない値） を追加"
    expect(await labels(null)).toEqual([unreadable, unreadable, unreadable])
    expect(await labels({ ...key, version: 2 })).toEqual([unreadable, unreadable, unreadable])
    expect(await labels(key)).toEqual(["牛乳 を追加", unreadable, unreadable])
  })

  it("パッチに名前がなければ、端末の行の e1 の名前を解いて出す", async () => {
    const key = await newKey()
    await db.items.add(item(uuid(1001), await encryptValue(key, { table: "items", column: "name", rowId: uuid(1001) }, "卵")))
    await db.syncQueue.add(op(1, { status: "failed", patch: { quantity: 2 } }))
    expect((await listFailedOperations(db, key))[0].label).toBe("卵 を変更")
    expect((await listFailedOperations(db))[0].label).toBe("（読めない値） を変更")
  })

  it.each([
    ["E2EE_KEY_OUTDATED", "暗号化の鍵が新しくなりました。この変更は送れません"],
    ["rejected:E2EE_KEY_OUTDATED", "暗号化の鍵が新しくなりました。この変更は送れません"],
    ["E2EE_NOT_ALLOWED_IN_GROUP", "グループのデータは暗号化して送れません"],
    ["E2EE_NO_KEYS", "暗号化の鍵が準備されていません"],
    ["E2EE_PLAINTEXT_REJECTED", "暗号化されていない変更は送れません"],
  ])("%s の理由は「%s」", (lastError, text) => {
    expect(describeFailureReason(lastError)).toBe(text)
  })
})

describe("listFailedOperations", () => {
  it("failed だけを積んだ順に、名前と理由の形にする", async () => {
    await db.items.add(item(uuid(1003), "卵"))
    await db.syncQueue.bulkAdd([
      op(3, { status: "failed", patch: { quantity: 2 }, lastError: "not_found" }),
      op(1, { type: "create", status: "failed", patch: { name: "牛乳" }, lastError: "forbidden" }),
      op(2, { status: "pending", patch: { name: "未送信" } }),
    ])
    expect(await listFailedOperations(db)).toEqual([
      { opId: uuid(1), label: "牛乳 を追加", reason: "権限がありません" },
      { opId: uuid(3), label: "卵 を変更", reason: "ほかの端末で削除されています" },
    ])
  })
})

describe("discardFailedOperation", () => {
  it("作成の変更を破棄すると端末の行も消え、同じ対象の後の操作も消え、カーソルを捨てる", async () => {
    await db.items.bulkAdd([item(uuid(1001), "牛乳"), item(uuid(1099), "ほか")])
    await db.syncQueue.bulkAdd([
      op(1, { type: "create", status: "failed", patch: { name: "牛乳" }, lastError: "forbidden" }),
      op(2, { entityId: uuid(1001), patch: { quantity: 3 } }),
      op(3, { entityId: uuid(1099), patch: { quantity: 1 } }),
      // 同じ ID でも entity が違えば消さない
      op(4, { entity: "tag", entityId: uuid(1001), patch: { name: "タグ" } }),
    ])
    await setMeta(db, "cursor", "c1")

    expect(await discardFailedOperation(db, uuid(1))).toBe(true)
    expect(await db.items.get(uuid(1001))).toBeUndefined()
    expect(await db.items.get(uuid(1099))).toBeDefined()
    expect((await db.syncQueue.toArray()).map((q) => q.id).sort()).toEqual([uuid(3), uuid(4)])
    expect(await getMeta(db, "cursor")).toBeUndefined()
    expect(await listFailedOperations(db)).toEqual([])
  })

  it("リストの作成を破棄するとリストの商品とその操作も消える", async () => {
    const listId = uuid(1001)
    await db.lists.add({ id: listId, name: "週末", status: "in_progress", createdAt: new Date(0) })
    const child = (id: string) => ({ id, listId, name: "子", quantity: 1, tagIds: [], checked: false, createdAt: new Date(0) })
    await db.listItems.bulkAdd([child(uuid(2001)), child(uuid(2002)), { ...child(uuid(2003)), listId: uuid(9999) }])
    await db.syncQueue.bulkAdd([
      op(1, { entity: "list", entityId: listId, type: "create", status: "failed", patch: { name: "週末" }, lastError: "forbidden" }),
      op(2, { entity: "listItem", entityId: uuid(2001), type: "create", patch: { listId, name: "子" } }),
      op(3, { entity: "listItem", entityId: uuid(2002), type: "create", patch: { listId, name: "子" } }),
      op(4, { entity: "list", entityId: listId, patch: { name: "週末2" } }),
      // 端末の行がない（先に消えた）商品の作成も、そのリストを指していれば消す
      op(5, { entity: "listItem", entityId: uuid(2004), type: "create", patch: { listId, name: "子" } }),
      op(6, { entity: "listItem", entityId: uuid(2003), patch: { checked: true } }),
    ])

    await discardFailedOperation(db, uuid(1))
    expect(await db.lists.get(listId)).toBeUndefined()
    expect((await db.listItems.toArray()).map((r) => r.id)).toEqual([uuid(2003)])
    expect((await db.syncQueue.toArray()).map((q) => q.id)).toEqual([uuid(6)])
  })

  it("更新の変更を破棄しても端末の行は残し、カーソルを捨てる", async () => {
    await db.items.add(item(uuid(1001), "端末の名前"))
    await db.syncQueue.add(op(1, { status: "failed", patch: { name: "端末の名前" }, lastError: "forbidden" }))
    await setMeta(db, "cursor", "c1")
    await discardFailedOperation(db, uuid(1))
    expect(await db.items.get(uuid(1001))).toBeDefined()
    expect(await db.syncQueue.count()).toBe(0)
    expect(await getMeta(db, "cursor")).toBeUndefined()
  })

  it("failed でない操作・ない操作は破棄しない", async () => {
    await db.syncQueue.add(op(1, { status: "pending", type: "create" }))
    await db.items.add(item(uuid(1001), "牛乳"))
    await setMeta(db, "cursor", "c1")
    expect(await discardFailedOperation(db, uuid(1))).toBe(false)
    expect(await discardFailedOperation(db, uuid(77))).toBe(false)
    expect(await db.syncQueue.count()).toBe(1)
    expect(await db.items.get(uuid(1001))).toBeDefined()
    expect(await getMeta(db, "cursor")).toBe("c1")
  })
})
