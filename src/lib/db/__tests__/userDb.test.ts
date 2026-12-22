// @vitest-environment node
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, describe, expect, it, vi } from "vitest"
import { GUEST_DB_NAME, ShoppingMemosDB } from "../index"
import { deleteMeta, getMeta, setMeta } from "../meta"
import { deleteUserDb, getUserDb, userDbName } from "../userDb"
import { attachVersionHandlers, isDbBlocked, subscribeDbBlocked } from "../versionEvents"

const USER = "user-1"

afterEach(async () => {
  await deleteUserDb(USER)
  await deleteUserDb("user-2")
})

describe("ユーザーごとの DB", () => {
  it("ユーザーごとに別の名前の DB を使い、同じユーザーには同じインスタンスを返す", async () => {
    expect(userDbName(USER)).toBe("ShoppingMemosDB-u-user-1")
    expect(getUserDb(USER)).toBe(getUserDb(USER))
    expect(getUserDb(USER).name).not.toBe(GUEST_DB_NAME)

    await getUserDb(USER).tags.add({ id: "t1", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    expect(await getUserDb("user-2").tags.count()).toBe(0)
  })

  it("ログアウトで DB ごと消える", async () => {
    await getUserDb(USER).tags.add({ id: "t1", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    await deleteUserDb(USER)
    expect(await Dexie.exists(userDbName(USER))).toBe(false)
    expect(await getUserDb(USER).tags.count()).toBe(0)
  })
})

describe("meta", () => {
  it("カーソル・時計のずれ・最終同期・所属グループを保存して読み出せる", async () => {
    const database = getUserDb(USER)
    expect(await getMeta(database, "cursor")).toBeUndefined()
    await setMeta(database, "cursor", "abc")
    await setMeta(database, "serverTimeOffset", -1200)
    await setMeta(database, "groupIds", ["g1"])
    expect(await getMeta(database, "cursor")).toBe("abc")
    expect(await getMeta(database, "serverTimeOffset")).toBe(-1200)
    expect(await getMeta(database, "groupIds")).toEqual(["g1"])
    await deleteMeta(database, "cursor")
    expect(await getMeta(database, "cursor")).toBeUndefined()
  })
})

describe("v9 → v10 の移行", () => {
  it("以前の形のキューを捨て、リストとリストのアイテムの updatedAt を createdAt で埋める", async () => {
    const name = `upgrade-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(9).stores({
      tags: "id, name, groupId, createdAt",
      items: "id, name, groupId, createdAt, purchasedAt, *tagIds",
      lists: "id, status, groupId, createdAt, purchasedAt",
      listItems: "id, listId, groupId, checked, *tagIds",
      groups: "id, ownerId, inviteCode, createdAt",
      groupMembers: "id, groupId, userId",
      syncQueue: "id, entity, createdAt, retryCount",
      pendingMerge: "key, userId",
    })
    const created = new Date("2026-01-01T00:00:00Z")
    await old.table("lists").add({ id: "l1", name: "週末", status: "in_progress", createdAt: created })
    await old.table("listItems").add({ id: "li1", listId: "l1", name: "牛乳", quantity: 1, tagIds: [], checked: false, createdAt: created })
    await old.table("syncQueue").add({ id: "q1", entity: "item", entityId: "x", operation: "create", payload: "{}", createdAt: created, retryCount: 0 })
    old.close()

    const upgraded = new ShoppingMemosDB(name)
    expect((await upgraded.lists.get("l1"))?.updatedAt).toEqual(created)
    expect((await upgraded.listItems.get("li1"))?.updatedAt).toEqual(created)
    expect(await upgraded.syncQueue.count()).toBe(0)
    expect(await upgraded.meta.count()).toBe(0)
    await upgraded.delete()
  })
})

describe("v11 → v12 の移行（#299 の段階 4）", () => {
  it("段階 3 の端末の行・キュー・鍵を変えずに、items と tags の name の索引だけを外す", async () => {
    const name = `upgrade-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(11).stores({
      tags: "id, name, groupId, createdAt",
      items: "id, name, groupId, createdAt, purchasedAt, *tagIds",
      lists: "id, status, groupId, createdAt, purchasedAt",
      listItems: "id, listId, groupId, checked, *tagIds",
      groups: "id, ownerId, inviteCode, createdAt",
      groupMembers: "id, groupId, userId",
      syncQueue: "id, &seq, [entity+entityId], status",
      pendingMerge: "key, userId",
      meta: "key",
      keyStore: "id",
    })
    const at = new Date("2026-12-22T00:00:00Z")
    const item = { id: "i1", name: "牛乳", quantity: 1, tagIds: ["t1"], createdAt: at, updatedAt: at }
    await old.table("items").add(item)
    await old.table("tags").add({ id: "t1", name: "食品", createdAt: at, updatedAt: at })
    await old.table("syncQueue").add({ id: "q1", seq: 1, entity: "item", entityId: "i1", type: "create", patch: { name: "牛乳" }, status: "pending" })
    await old.table("keyStore").add({ id: "key", generation: 1 })
    await old.table("meta").add({ key: "cursor", value: "c1" })
    old.close()

    const upgraded = new ShoppingMemosDB(name)
    expect(await upgraded.items.toArray()).toEqual([item])
    expect((await upgraded.tags.get("t1"))?.name).toBe("食品")
    expect((await upgraded.syncQueue.toArray())[0].patch).toEqual({ name: "牛乳" })
    expect(await upgraded.keyStore.count()).toBe(1)
    expect(await getMeta(upgraded, "cursor")).toBe("c1")
    for (const table of [upgraded.items, upgraded.tags]) {
      expect(table.schema.indexes.map((index) => index.name)).not.toContain("name")
    }
    expect(await upgraded.items.where("tagIds").equals("t1").count()).toBe(1)
    await upgraded.delete()
  })

  it("開く前に待つものがあれば、済むまで開かない", async () => {
    let finish = () => {}
    const waiting = new Promise<void>((resolve) => (finish = resolve))
    const database = new ShoppingMemosDB(`wait-${crypto.randomUUID()}`, () => waiting)
    const counted = vi.fn()
    const count = database.items.count().then(counted)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(database.isOpen()).toBe(false)
    expect(counted).not.toHaveBeenCalled()
    finish()
    await count
    expect(counted).toHaveBeenCalledWith(0)
    await database.delete()
  })

  it("待つ間に閉じて消した DB を、待った後に作り直さない", async () => {
    let finish = () => {}
    const waiting = new Promise<void>((resolve) => (finish = resolve))
    const name = `closed-${crypto.randomUUID()}`
    const database = new ShoppingMemosDB(name, () => waiting)
    const opening = database.open().then(
      () => "opened",
      (error: Error) => error.name
    )
    database.close()
    await Dexie.delete(name)
    finish()
    expect(await opening).toBe("DatabaseClosedError")
    expect(await Dexie.exists(name)).toBe(false)
  })
})

describe("バージョン更新のイベント", () => {
  it("versionchange を受けたら DB を閉じてリロードする", async () => {
    const name = `vc-${crypto.randomUUID()}`
    const reload = vi.fn()
    const oldTab = new Dexie(name)
    oldTab.version(1).stores({ a: "id" })
    attachVersionHandlers(oldTab, reload)
    await oldTab.open()

    const newTab = new Dexie(name)
    newTab.version(2).stores({ a: "id", b: "id" })
    await newTab.open()

    expect(reload).toHaveBeenCalledTimes(1)
    expect(oldTab.isOpen()).toBe(false)
    await newTab.delete()
  })

  it("古い接続が閉じない間は blocked になり、開けたら戻る", async () => {
    const name = `blocked-${crypto.randomUUID()}`
    const oldTab = new Dexie(name)
    oldTab.version(1).stores({ a: "id" })
    // 古いタブが versionchange で閉じない（ハンドラが付いていない古いコード）
    oldTab.on("versionchange", () => false)
    await oldTab.open()

    const listener = vi.fn()
    const unsubscribe = subscribeDbBlocked(listener)
    const newTab = new Dexie(name)
    newTab.version(2).stores({ a: "id", b: "id" })
    attachVersionHandlers(newTab, vi.fn())
    const opening = newTab.open()

    await vi.waitFor(() => expect(isDbBlocked()).toBe(true))
    oldTab.close()
    await opening
    expect(isDbBlocked()).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    await newTab.delete()
  })
})
