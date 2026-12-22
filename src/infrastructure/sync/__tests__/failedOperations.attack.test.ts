// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { getMeta, setMeta } from "@/lib/db/meta"
import { UNKNOWN_REASON_TEXT, describeFailureReason, describeOperation, discardFailedOperation, listFailedOperations } from "../failedOperations"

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
const child = (id: string, listId: string) => ({ id, listId, name: "子", quantity: 1, tagIds: [], checked: false, createdAt: new Date(0) })

beforeEach(() => {
  db = new ShoppingMemosDB(`failed-ops-attack-${crypto.randomUUID()}`)
})
afterEach(async () => {
  await db.delete()
})

describe("describeFailureReason の攻撃", () => {
  it.each([
    "toString",
    "constructor",
    "__proto__",
    "hasOwnProperty",
    "valueOf",
    "rejected:toString",
    "rejected:__proto__",
    "rejected:constructor",
    "rejected:rejected:forbidden",
    "REJECTED:forbidden",
    " forbidden",
    "forbidden ",
    "Forbidden",
    "",
    "rejected:",
  ])("知らない値 %j は一般の文言になり、関数やオブジェクトを返さない", (lastError) => {
    const text = describeFailureReason(lastError)
    expect(typeof text).toBe("string")
    expect(text).toBe(UNKNOWN_REASON_TEXT)
  })

  it("rejected:<既知の理由> は既知の文言になる", () => {
    expect(describeFailureReason("rejected:forbidden")).toBe("権限がありません")
    expect(describeFailureReason("rejected:list_completed")).toBe("買い物が完了したリストです")
  })
})

describe("describeOperation の攻撃", () => {
  it("名前が空白だけ・数値・null のときは端末の行の名前→（名前なし）に落ちる", async () => {
    expect(await describeOperation(op(1, { patch: { name: "   " } }), "卵")).toBe("卵 を変更")
    expect(await describeOperation(op(1, { patch: { name: 5 } }), undefined)).toBe("（名前なし） を変更")
    expect(await describeOperation(op(1, { patch: { name: null } }), null)).toBe("（名前なし） を変更")
    expect(await describeOperation(op(1, { patch: { name: "" } }), "")).toBe("（名前なし） を変更")
  })

  it("名前の HTML はそのままの文字列で返す（描画側が文字として描く）", async () => {
    expect(await describeOperation(op(1, { type: "create", patch: { name: "<script>alert(1)</script>" } }))).toBe(
      "<script>alert(1)</script> を追加"
    )
  })

  it("checked だけでも listItem の update 以外は「のチェック」にしない", async () => {
    expect(await describeOperation(op(1, { entity: "item", patch: { checked: true } }), "パン")).toBe("パン を変更")
    expect(await describeOperation(op(1, { entity: "listItem", type: "create", patch: { checked: true } }), "パン")).toBe("パン を追加")
    expect(await describeOperation(op(1, { entity: "listItem", type: "delete" }), "パン")).toBe("パン を削除")
  })
})

describe("listFailedOperations の攻撃", () => {
  it("端末の行がなく、行の name が HTML でも文字列のまま返す。lastError の文字列は出さない", async () => {
    await db.items.add(item(uuid(1001), "<b>牛乳</b>"))
    await db.syncQueue.bulkAdd([
      op(1, { status: "failed", lastError: "<img src=x onerror=alert(1)>" }),
      op(2, { entityId: uuid(5555), type: "delete", status: "failed", lastError: "toString" }),
    ])
    const list = await listFailedOperations(db)
    expect(list).toEqual([
      { opId: uuid(1), label: "<b>牛乳</b> を変更", reason: UNKNOWN_REASON_TEXT },
      { opId: uuid(2), label: "（名前なし） を削除", reason: UNKNOWN_REASON_TEXT },
    ])
  })

  it("pending・inflight は出さず、seq が大きい順に積まれていても seq の順に並べる", async () => {
    await db.syncQueue.bulkAdd([
      op(3, { status: "failed" }),
      op(1, { status: "failed" }),
      op(2, { status: "inflight" }),
      op(4, { status: "pending" }),
    ])
    expect((await listFailedOperations(db)).map((f) => f.opId)).toEqual([uuid(1), uuid(3)])
  })
})

describe("discardFailedOperation の境界", () => {
  it("同じ entityId で entity が違う操作は消さず、行も消さない（作成の破棄）", async () => {
    const id = uuid(1001)
    await db.items.add(item(id, "牛乳"))
    await db.tags.add({ id, name: "同じ ID のタグ", createdAt: new Date(0), updatedAt: new Date(0) })
    await db.syncQueue.bulkAdd([
      op(1, { entityId: id, type: "create", status: "failed" }),
      op(2, { entity: "tag", entityId: id, patch: { name: "x" } }),
      op(3, { entity: "listItem", entityId: id, patch: { checked: true } }),
    ])
    await discardFailedOperation(db, uuid(1))
    expect(await db.items.get(id)).toBeUndefined()
    expect(await db.tags.get(id)).toBeDefined()
    expect((await db.syncQueue.toArray()).map((q) => q.id).sort()).toEqual([uuid(2), uuid(3)])
  })

  it("リストの作成の破棄で、同じ ID のリストの商品の行がなくても別リストの商品は消さない", async () => {
    const listId = uuid(1001)
    await db.lists.add({ id: listId, name: "週末", status: "in_progress", createdAt: new Date(0) })
    await db.listItems.bulkAdd([child(uuid(2001), listId), child(uuid(2002), uuid(9999))])
    await db.syncQueue.bulkAdd([
      op(1, { entity: "list", entityId: listId, type: "create", status: "failed" }),
      op(2, { entity: "listItem", entityId: uuid(2002), type: "create", patch: { listId: uuid(9999), name: "別" } }),
      // 別 entity だが entityId がリストと同じ item の操作
      op(3, { entity: "item", entityId: listId, patch: { name: "x" } }),
    ])
    await discardFailedOperation(db, uuid(1))
    expect((await db.listItems.toArray()).map((r) => r.id)).toEqual([uuid(2002)])
    expect((await db.syncQueue.toArray()).map((q) => q.id).sort()).toEqual([uuid(2), uuid(3)])
  })

  it("リストの作成の破棄で、子の商品の update / delete の操作（patch に listId がない）も消える", async () => {
    const listId = uuid(1001)
    await db.lists.add({ id: listId, name: "週末", status: "in_progress", createdAt: new Date(0) })
    await db.listItems.add(child(uuid(2001), listId))
    await db.syncQueue.bulkAdd([
      op(1, { entity: "list", entityId: listId, type: "create", status: "failed" }),
      op(2, { entity: "listItem", entityId: uuid(2001), patch: { checked: true } }),
      op(3, { entity: "listItem", entityId: uuid(2001), type: "delete", status: "inflight" }),
      op(4, { entity: "listItem", entityId: uuid(2001), patch: { name: "x" }, status: "failed" }),
    ])
    await discardFailedOperation(db, uuid(1))
    expect(await db.listItems.count()).toBe(0)
    expect(await db.syncQueue.count()).toBe(0)
  })

  it("送信中の操作が同じ対象にあっても、同じ対象の操作を全部消す", async () => {
    await db.items.add(item(uuid(1001), "牛乳"))
    await db.syncQueue.bulkAdd([
      op(1, { entityId: uuid(1001), type: "create", status: "failed" }),
      op(2, { entityId: uuid(1001), status: "inflight" }),
      op(3, { entityId: uuid(1001), status: "pending" }),
    ])
    expect(await discardFailedOperation(db, uuid(1))).toBe(true)
    expect(await db.syncQueue.count()).toBe(0)
    expect(await db.items.get(uuid(1001))).toBeUndefined()
  })

  it("update の failed を破棄しても、同じ対象の別の failed も消える（再び failed にならない）", async () => {
    await db.syncQueue.bulkAdd([
      op(1, { entityId: uuid(1001), status: "failed" }),
      op(2, { entityId: uuid(1001), status: "failed" }),
      op(3, { entityId: uuid(1002), status: "failed" }),
    ])
    await discardFailedOperation(db, uuid(1))
    expect((await listFailedOperations(db)).map((f) => f.opId)).toEqual([uuid(3)])
  })

  it("同じ opId を 2 回破棄しても 2 回目は false で、何も壊さない", async () => {
    await db.syncQueue.bulkAdd([op(1, { status: "failed" }), op(2, { entityId: uuid(2002), status: "failed" })])
    await setMeta(db, "cursor", "c1")
    expect(await discardFailedOperation(db, uuid(1))).toBe(true)
    await setMeta(db, "cursor", "c2")
    expect(await discardFailedOperation(db, uuid(1))).toBe(false)
    expect(await getMeta(db, "cursor")).toBe("c2")
    expect(await db.syncQueue.count()).toBe(1)
  })

  it("同時に 2 件を破棄しても両方消え、一覧が壊れない", async () => {
    await db.syncQueue.bulkAdd([
      op(1, { entityId: uuid(1001), status: "failed" }),
      op(2, { entityId: uuid(1002), status: "failed" }),
      op(3, { entityId: uuid(1001), status: "failed" }),
    ])
    const results = await Promise.all([discardFailedOperation(db, uuid(1)), discardFailedOperation(db, uuid(2)), discardFailedOperation(db, uuid(3))])
    // op(3) は op(1) と同じ対象なので、先に消されて false でもよい
    expect(results.filter(Boolean).length).toBeGreaterThanOrEqual(2)
    expect(await db.syncQueue.count()).toBe(0)
  })

  it("途中で失敗したらトランザクションごと戻る（行もキューもカーソルも残る）", async () => {
    await db.items.add(item(uuid(1001), "牛乳"))
    await db.syncQueue.add(op(1, { entityId: uuid(1001), type: "create", status: "failed" }))
    await setMeta(db, "cursor", "c1")
    // 未知の entity で TABLE_OF の引きが失敗する状況を作る
    await db.syncQueue.add(op(2, { entity: "nope" as never, entityId: uuid(1001), type: "create", status: "failed" }))
    await expect(discardFailedOperation(db, uuid(2))).rejects.toBeDefined()
    expect(await db.syncQueue.count()).toBe(2)
    expect(await db.items.get(uuid(1001))).toBeDefined()
    expect(await getMeta(db, "cursor")).toBe("c1")
  })
})
