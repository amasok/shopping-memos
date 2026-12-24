// @vitest-environment node
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { USER_DB_VERSION } from "@/lib/sw/version"
import { GUEST_DB_NAME, ShoppingMemosDB } from "../index"
import { deleteMeta, getMeta, setMeta } from "../meta"
import { deleteUserDb, getUserDb, userDbName } from "../userDb"
import { attachVersionHandlers, DB_OPEN_TIMEOUT_MS, isDbBlocked, subscribeDbBlocked } from "../versionEvents"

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
    // SW に聞く版は、Dexie の版とそろえる（前の版のアプリが新しい DB を開かないように。#300）
    expect(upgraded.verno).toBe(USER_DB_VERSION)
    await upgraded.delete()
  })

  it("開く前に待つものがあれば、済むまで開かない", async () => {
    let finish = () => {}
    const waiting = new Promise<void>((resolve) => (finish = resolve))
    const database = new ShoppingMemosDB(`wait-${crypto.randomUUID()}`, () => waiting)
    const counted = vi.fn()
    const count = database.items.count().then(counted)
    // 待つもののない DB で、後から始めた同じ読み込みが終わるまで待つ（待たずに開いていれば、先に読み終えている）
    const other = new ShoppingMemosDB(`no-wait-${crypto.randomUUID()}`)
    await other.items.count()
    await other.delete()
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
    const newTab = new ShoppingMemosDB(name)
    const opening = newTab.open()

    // 5 秒を待たずに出る（waitFor の既定は 1 秒まで）
    await vi.waitFor(() => expect(isDbBlocked()).toBe(true))
    oldTab.close()
    await opening
    expect(isDbBlocked()).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    await newTab.delete()
  })
})

/** #354 の D1 */
describe("端末の DB を開けないときの案内", () => {
  /** ほかのページが開いたままの DB に、削除の要求を残す（後から開く側に blocked は来ない） */
  async function leavePendingDeletion(name: string): Promise<IDBDatabase> {
    const stuck = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    indexedDB.deleteDatabase(name)
    return stuck
  }

  const never = () => new Promise<void>(() => {})
  const listener = vi.fn()
  let unsubscribe = () => {}

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    listener.mockReset()
    unsubscribe = subscribeDbBlocked(listener)
  })

  afterEach(() => {
    unsubscribe()
    vi.useRealTimers()
    expect(isDbBlocked()).toBe(false)
  })

  it("blocked が来なくても 5 秒で開けなければ案内を出し開けたら消す", async () => {
    const stuck = await leavePendingDeletion(userDbName(USER))
    const database = getUserDb(USER)
    const onBlocked = vi.fn()
    database.on("blocked", onBlocked)
    const opening = database.open()

    await vi.advanceTimersByTimeAsync(DB_OPEN_TIMEOUT_MS - 1)
    expect(isDbBlocked()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(isDbBlocked()).toBe(true)
    expect(onBlocked).not.toHaveBeenCalled()

    stuck.close()
    await opening
    expect(isDbBlocked()).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("ゲストの DB が開けてもユーザー DB の案内は消えない", async () => {
    const stuck = await leavePendingDeletion(userDbName(USER))
    const opening = getUserDb(USER).open()
    await vi.advanceTimersByTimeAsync(DB_OPEN_TIMEOUT_MS)
    expect(isDbBlocked()).toBe(true)

    const guest = new ShoppingMemosDB(`guest-${crypto.randomUUID()}`)
    await guest.open()
    expect(isDbBlocked()).toBe(true)

    stuck.close()
    await opening
    await guest.delete()
  })

  it("すぐに開ければ案内を出さない", async () => {
    await getUserDb(USER).open()
    await vi.advanceTimersByTimeAsync(DB_OPEN_TIMEOUT_MS * 2)
    expect(listener).not.toHaveBeenCalled()
  })

  it("開くのに失敗したら案内を残さない", async () => {
    let fail: (error: Error) => void = () => {}
    const waiting = new Promise<void>((_, reject) => (fail = reject))
    const database = new ShoppingMemosDB(`fail-${crypto.randomUUID()}`, () => waiting)
    const opening = database.open().catch((error: Error) => error.message)
    await vi.advanceTimersByTimeAsync(DB_OPEN_TIMEOUT_MS)
    expect(isDbBlocked()).toBe(true)

    fail(new Error("sw"))
    expect(await opening).toBe("sw")
    expect(isDbBlocked()).toBe(false)
  })

  it("測っている途中にまた open が呼ばれても、5 秒を始め直さない", async () => {
    let finish = () => {}
    const waiting = new Promise<void>((resolve) => (finish = resolve))
    const database = new ShoppingMemosDB(`again-${crypto.randomUUID()}`, () => waiting)
    const first = database.open()
    await vi.advanceTimersByTimeAsync(DB_OPEN_TIMEOUT_MS - 1_000)
    const second = database.open()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(isDbBlocked()).toBe(true)

    finish()
    await Promise.all([first, second])
    expect(isDbBlocked()).toBe(false)
    await database.delete()
  })

  it("閉じた接続の案内は残さず、閉じた後に 5 秒たっても出さない", async () => {
    const shown = new ShoppingMemosDB(`shown-${crypto.randomUUID()}`, never)
    void shown.open()
    await vi.advanceTimersByTimeAsync(DB_OPEN_TIMEOUT_MS)
    expect(isDbBlocked()).toBe(true)
    shown.close()
    expect(isDbBlocked()).toBe(false)

    const closedEarly = new ShoppingMemosDB(`early-${crypto.randomUUID()}`, never)
    void closedEarly.open()
    closedEarly.close()
    await vi.advanceTimersByTimeAsync(DB_OPEN_TIMEOUT_MS)
    expect(isDbBlocked()).toBe(false)
  })

  it("閉じた後に届いた blocked では案内を出さない", () => {
    const database = new ShoppingMemosDB(`late-${crypto.randomUUID()}`, never)
    void database.open()
    database.close()
    ;(database.on("blocked") as unknown as { fire: (event: unknown) => void }).fire({})
    expect(isDbBlocked()).toBe(false)
  })

  it("前の open の失敗では、開き直した open の案内を消さない", async () => {
    const waits: (() => void)[] = []
    const database = new ShoppingMemosDB(
      `reopen-${crypto.randomUUID()}`,
      () => new Promise<void>((resolve) => waits.push(resolve))
    )
    const first = database.open().catch((error: Error) => error.name)
    database.close({ disableAutoOpen: false })
    const second = database.open()
    await vi.advanceTimersByTimeAsync(DB_OPEN_TIMEOUT_MS)
    expect(isDbBlocked()).toBe(true)

    waits[0]()
    expect(await first).toBe("DatabaseClosedError")
    expect(isDbBlocked()).toBe(true)

    waits[1]()
    await second
    expect(isDbBlocked()).toBe(false)
    await database.delete()
  })
})
