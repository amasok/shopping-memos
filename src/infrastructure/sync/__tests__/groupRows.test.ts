// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { queryItems } from "@/hooks/data/catalogQueries"
import { queryListItems } from "@/hooks/data/shoppingQueries"
import { createItem, updateItem } from "@/infrastructure/local/catalogRepository"
import { createClock } from "@/infrastructure/local/clock"
import type { LocalStore } from "@/infrastructure/local/repository"
import { openGroupNames, sealGroupName } from "@/infrastructure/local/rowCipher"
import { addItemToList, addNewItemToList, createList } from "@/infrastructure/local/shoppingRepository"
import { ShoppingMemosDB } from "@/lib/db"
import { createFakeKeys, createFakeServer } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import { createFakeGroupServer } from "@/modules/e2ee/application/client/__tests__/fakeGroupServer"
import { createE2eeSession, KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { createGroupKeyring, GroupKeyWaitingError } from "@/modules/e2ee/application/client/groupKeyring"
import { encryptValue, generateGroupKey, type GroupKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { UNREADABLE_TEXT, type E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import { createGroupKeyStore } from "@/modules/e2ee/infrastructure/groupKeyStore"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import type { SyncPullInput, SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { createDeviceKeys, groupValue } from "@/test/groupKeyDevice"
import { SyncEngine } from "../SyncEngine"

/** 端末の DB と同期での、グループの行の値（#300 の 2.2） */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "22222222-2222-4222-8222-222222222222"
const OTHER_GROUP = "33333333-3333-4333-8333-333333333333"
const TIME = "2026-12-23T10:00:00.000Z"
const at = new Date(TIME)
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const ITEM = uuid(1)
const itemName = (rowId: string): E2eeCell => ({ table: "items", column: "name", rowId })

let db: ShoppingMemosDB
let engine: SyncEngine

const serverItem = (name: string, over: Record<string, unknown> = {}) => ({
  id: ITEM, name, quantity: 1, memo: null, tagIds: [], groupId: null, createdAt: TIME, updatedAt: TIME, deletedAt: null, purchasedAt: null, ...over,
})
const applyAll = async (input: SyncPushInput): Promise<SyncPushOutput> => ({
  serverTime: TIME,
  results: input.operations.map(({ opId }) => ({ opId, status: "applied" as const })),
})

/** 鍵を開いた端末と、グループの鍵のサーバーの役 */
async function setup() {
  const device = await createDeviceKeys(USER)
  const personal: ValueKey = { version: 1, key: device.dataKey }
  const keys = await createFakeKeys()
  keys.state.key = personal
  keys.state.started = true
  const session = createE2eeSession({ userId: USER, api: createFakeServer().api, keys: keys.keys })
  await session.load()
  const server = createFakeGroupServer(device)
  const newKeyring = () =>
    createGroupKeyring({ userId: USER, api: server.api, keys: keys.keys, store: createGroupKeyStore(async () => db) })
  const keyring = newKeyring()
  let changes: Record<string, unknown[]> = {}
  const pull = vi.fn(async (input: SyncPullInput) => {
    void input
    const [groupIds, groupStates] = server.pulled()
    return {
      changes: { tags: [], items: [], lists: [], listItems: [], ...changes },
      nextCursor: "c1", hasMore: false, serverTime: TIME, memberships: { groupIds }, groupStates,
    } as SyncPullOutput
  })
  const push = vi.fn(applyAll)
  engine = new SyncEngine({
    db, transport: { push, pull }, e2ee: session, groupKeys: keyring, lockName: "group-rows", locks: null,
    setTimer: () => 0, clearTimer: () => {},
  })
  const store: LocalStore = {
    db, clock: createClock(0, () => at.getTime()), queue: true,
    sealingKey: session.sealingKey, openKey: session.currentKey, groupKeys: keyring.getView,
  }
  /** サーバーの行を届けて同期する */
  const receive = async (next: Record<string, unknown[]> = {}) => {
    changes = next
    await engine.sync()
  }
  const names = async (groupId?: string) => (await queryItems(store, { groupId })).map(({ name }) => name)
  const close = () => void (keys.state.key = null)
  return { personal, server, keyring, newKeyring, push, store, receive, names, close }
}

/** 今の鍵を持つ、切り替え済みのグループ */
async function withGroup(by: "self" | "none" = "self") {
  const device = await setup()
  const key = generateGroupKey(GROUP, 1)
  await device.server.putKey(key, by)
  await device.receive()
  return { ...device, key }
}
const scopeOf = (value: unknown) => {
  const envelope = parseE1Envelope(String(value))
  return envelope?.scope === "group" ? envelope.keyId : envelope?.scope
}

beforeEach(() => {
  db = new ShoppingMemosDB(`group-rows-${crypto.randomUUID()}`)
})
afterEach(async () => {
  await engine.stop()
  vi.restoreAllMocks()
  await db.delete()
})

describe("グループの行の書き込み", () => {
  it("端末の DB にもキューにも今の鍵の e1.g で入り、画面には読める値が出る", async () => {
    const { store, key, names, push } = await withGroup()
    const item = await createItem(store, { name: "卵", memo: "10 個", quantity: 1, tagIds: [], groupId: GROUP })
    expect(item.name).toBe("卵")
    const row = (await db.items.get(item.id))!
    expect([row.name, row.memo].map(scopeOf)).toEqual([key.keyId, key.keyId])
    const [op] = await db.syncQueue.toArray()
    expect(op).toMatchObject({ groupScoped: true, groupId: GROUP })
    expect([op.patch!.name, op.patch!.memo].map(scopeOf)).toEqual([key.keyId, key.keyId])
    expect(await names(GROUP)).toEqual(["卵"])

    await updateItem(store, { id: item.id, name: "有精卵" })
    expect(await names(GROUP)).toEqual(["有精卵"])
    await engine.sync()
    expect(push).toHaveBeenCalled()
    expect(JSON.stringify(push.mock.calls)).not.toMatch(/卵|10 個/)
  })

  it("リストの商品は、親のリストのグループの鍵で暗号化する", async () => {
    const { store, key } = await withGroup()
    const list = await createList(store, { name: "週末", groupId: GROUP } as never)
    const entry = await addNewItemToList(store, { listId: list.id, name: "パン", quantity: 1 } as never)
    expect(scopeOf((await db.listItems.get(entry.id))!.name)).toBe(key.keyId)
    expect(await queryListItems(store, [list.id])).toMatchObject([{ name: "パン" }])
  })

  it("鍵待ちのグループには書けず、平文は端末のどこにも残らない", async () => {
    const { store } = await withGroup("none")
    await expect(createItem(store, { name: "卵", quantity: 1, tagIds: [], groupId: GROUP })).rejects.toThrow(GroupKeyWaitingError)
    expect([await db.items.count(), await db.syncQueue.count()]).toEqual([0, 0])
    // 個人の行には、今までどおり書ける
    await createItem(store, { name: "米", quantity: 1, tagIds: [] })
    expect(await db.syncQueue.count()).toBe(1)
  })

  it("鍵が閉じていれば、暗号化したグループにだけ書けず、平文のグループには書ける", async () => {
    const { store, server, receive, close } = await withGroup()
    server.addPlain(OTHER_GROUP)
    await receive()
    close()
    await expect(createItem(store, { name: "卵", quantity: 1, tagIds: [], groupId: GROUP })).rejects.toThrow(KeyClosedError)
    await createItem(store, { name: "塩", quantity: 1, tagIds: [], groupId: OTHER_GROUP })
    expect((await db.items.toArray()).map(({ name }) => name)).toEqual(["塩"])
  })
})

describe("グループの行の読み出し", () => {
  // Scenario: 個人の行に見せかけた値は解かない
  it("個人の商品「薬」にグループの ID を付けて返されても解かず、グループのリストに写せない", async () => {
    const { personal, store, receive, names } = await withGroup()
    const list = await createList(store, { name: "週末", groupId: GROUP } as never)
    const secret = await encryptValue(personal, itemName(ITEM), "薬")
    await receive({ items: [serverItem(secret)] })
    expect(await names()).toEqual(["薬"])
    await receive({ items: [serverItem(secret, { groupId: GROUP })] })
    expect(await names(GROUP)).toEqual([UNREADABLE_TEXT])
    await expect(addItemToList(store, { listId: list.id, itemId: ITEM })).rejects.toThrow()

    // 端末の行が e1.p のままグループの行になっていても（前の版の端末の DB など）、読むときに解かない
    await db.items.update(ITEM, { name: secret })
    expect(await names(GROUP)).toEqual([UNREADABLE_TEXT])
    await expect(addItemToList(store, { listId: list.id, itemId: ITEM })).rejects.toThrow()
    expect(JSON.stringify([await db.listItems.toArray(), await db.syncQueue.toArray()])).not.toContain("薬")
  })

  it("ほかのグループの鍵の値も、個人の行に付いた今のグループの鍵の値も解かない", async () => {
    const { server, key, receive, names } = await withGroup()
    const other = generateGroupKey(OTHER_GROUP, 1)
    await server.putKey(other, "self")
    const foreign = await groupValue(other, itemName(ITEM), "秘密")
    const own = await groupValue(key, itemName(uuid(3)), "秘密")
    await receive({ items: [serverItem(foreign, { groupId: GROUP }), serverItem(own, { id: uuid(3) })] })
    expect(await names(GROUP)).toEqual([UNREADABLE_TEXT])
    expect(await names()).toEqual([UNREADABLE_TEXT])
  })

  it("切り替え済みと知っているグループの平文は読めない値にし、切り替え中なら読める", async () => {
    const { server, receive, names } = await withGroup()
    await server.putKey(generateGroupKey(OTHER_GROUP, 1), "self", undefined, "switching")
    await receive({
      items: [serverItem("偽の卵", { groupId: GROUP }), serverItem("塩", { id: uuid(3), groupId: OTHER_GROUP })],
    })
    expect(await names(GROUP)).toEqual([UNREADABLE_TEXT])
    expect(await names(OTHER_GROUP)).toEqual(["塩"])
  })

  it("鍵待ちの間に届いた値は e1.g のまま残し、鍵を受け取ると読める", async () => {
    const { server, key, receive, names } = await withGroup("none")
    await receive({ items: [serverItem(await groupValue(key, itemName(ITEM), "卵"), { groupId: GROUP })] })
    expect(await names(GROUP)).toEqual([UNREADABLE_TEXT])
    server.groups.delete(GROUP)
    await server.putKey(key, "self")
    await receive()
    expect(await names(GROUP)).toEqual(["卵"])
  })

  it("鍵を閉じると、グループの値も読めない", async () => {
    const { store, names, close } = await withGroup()
    await createItem(store, { name: "卵", quantity: 1, tagIds: [], groupId: GROUP })
    close()
    await expect(names(GROUP)).rejects.toThrow(KeyClosedError)
  })

  it("グループの鍵を取れなくても、個人の同期は進む", async () => {
    const { server, store, receive, push } = await withGroup("none")
    server.api.getState.mockRejectedValue(new Error("network"))
    await createItem(store, { name: "米", quantity: 1, tagIds: [] })
    await receive()
    expect(push).toHaveBeenCalledTimes(1)
    expect(await db.syncQueue.count()).toBe(0)
    expect(engine.getState()).toMatchObject({ isOnline: true, sessionExpired: false })
  })
})

describe("消えたグループの行", () => {
  /** グループが消えて、作った商品「米」が個人の行になった */
  async function gone(key: GroupKey, device: Awaited<ReturnType<typeof setup>>) {
    device.server.groups.get(GROUP)!.isMember = false
    await device.receive({ items: [serverItem(await groupValue(key, itemName(ITEM), "米"))] })
  }

  it("個人の行に残った e1.g を読め、平文と数えて包み直さない。書き換えた列は e1.p になる", async () => {
    const device = await withGroup()
    await gone(device.key, device)
    expect(await device.names()).toEqual(["米"])
    await engine.sync()
    expect(scopeOf((await db.items.get(ITEM))!.name)).toBe(device.key.keyId)
    await updateItem(device.store, { id: ITEM, name: "玄米" })
    expect(scopeOf((await db.items.get(ITEM))!.name)).toBe("personal")
    expect(await device.names()).toEqual(["玄米"])
  })

  it("グループを知らない新しい端末でも、本人の包みを読み直して読める", async () => {
    const device = await setup()
    const key = generateGroupKey(GROUP, 1)
    await device.server.putKey(key, "self")
    await gone(key, device)
    expect(device.server.api.listMyWraps).toHaveBeenCalled()
    expect(await device.names()).toEqual(["米"])
  })
})

describe("送信できなかった変更の名前", () => {
  it("グループの行はそのグループの鍵で解き、鍵がなければ読めない値にする", async () => {
    const { store, personal, close } = await withGroup()
    const item = await createItem(store, { name: "卵", quantity: 1, tagIds: [], groupId: GROUP })
    await db.syncQueue.where("entityId").equals(item.id).modify({ status: "failed", lastError: "forbidden" })
    expect((await engine.listFailed(personal)).map(({ label }) => label)).toEqual(["卵 を追加"])
    // 端末の行が消えた後でも、積んだときのグループで解く
    await db.items.delete(item.id)
    expect((await engine.listFailed(personal)).map(({ label }) => label)).toEqual(["卵 を追加"])
    close()
    expect((await engine.listFailed(null)).map(({ label }) => label)).toEqual([`${UNREADABLE_TEXT} を追加`])
  })
})

describe("グループの名前", () => {
  const cell: E2eeCell = { table: "groups", column: "name", rowId: GROUP }

  it("そのグループの鍵の値だけを解き、切り替え済みのグループの平文は出さない", async () => {
    const { key, keyring } = await withGroup()
    const show = async (name: string) => (await openGroupNames(keyring.getView(), [{ id: GROUP, name }]))[0].name
    expect(await show(await groupValue(key, cell, "家族"))).toBe("家族")
    expect(await show(await groupValue(generateGroupKey(GROUP, 1), cell, "偽"))).toBe(UNREADABLE_TEXT)
    expect(await show("偽の家族")).toBe(UNREADABLE_TEXT)
    expect(await openGroupNames(keyring.getView(), [{ id: OTHER_GROUP, name: "友だち" }])).toEqual([
      { id: OTHER_GROUP, name: "友だち" },
    ])
  })

  it("名前の変更は今の鍵で包み、鍵待ちなら例外にする。平文のグループはそのまま", async () => {
    const { key, keyring } = await withGroup()
    const sealed = await sealGroupName(keyring.getView(), GROUP, "実家")
    expect(scopeOf(sealed)).toBe(key.keyId)
    expect((await openGroupNames(keyring.getView(), [{ id: GROUP, name: sealed }]))[0].name).toBe("実家")
    expect(await sealGroupName(keyring.getView(), OTHER_GROUP, "友だち")).toBe("友だち")
    await engine.stop()
    await db.delete()
    db = new ShoppingMemosDB(`group-rows-${crypto.randomUUID()}`)
    const waiting = await withGroup("none")
    await expect(sealGroupName(waiting.keyring.getView(), GROUP, "実家")).rejects.toThrow(GroupKeyWaitingError)
  })
})

describe("暗号化したグループのない利用者（スイッチが off）", () => {
  it("平文のグループの商品は、平文のまま送り、鍵の API を呼ばない", async () => {
    const { server, store, receive, names, push } = await setup()
    server.addPlain(GROUP)
    await receive({ items: [serverItem("塩", { groupId: GROUP })] })
    await createItem(store, { name: "卵", quantity: 1, tagIds: [], groupId: GROUP })
    expect((await names(GROUP)).sort()).toEqual(["卵", "塩"].sort())
    await engine.sync()
    expect(push.mock.calls.at(-1)![0].operations[0].patch).toMatchObject({ name: "卵" })
    expect(server.api.getState).not.toHaveBeenCalled()
    expect(server.api.listMyWraps).not.toHaveBeenCalled()
  })
})
