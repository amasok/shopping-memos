// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createItem, deleteItem, updateItem } from "@/infrastructure/local/catalogRepository"
import { openRow } from "@/test/openRow"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { setMeta } from "@/lib/db/meta"
import { encryptValue, generateGroupKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import type { SyncPushInput, SyncPushResult } from "@/shared/schemas/sync"
import { groupValue } from "@/test/groupKeyDevice"
import type { SyncEngine } from "../SyncEngine"
import { createGroupDevice, TIME } from "./groupDevice"

/** 鍵が合わずに送れない変更を失わないこと（#300 の 2.3。design-migration.md の「断られた変更を失わない」） */
const GROUP = "22222222-2222-4222-8222-222222222222"
const OTHER_GROUP = "33333333-3333-4333-8333-333333333333"
const ITEM = "00000000-0000-4000-8000-000000000001"

let db: ShoppingMemosDB
let engine: SyncEngine

type Device = Awaited<ReturnType<typeof createGroupDevice>>
type Sent = SyncPushInput["operations"][number]

/** グループの鍵の規則だけを、本物のサーバーと同じに確かめて断る */
function strictServer(device: Device) {
  const groupOf = new Map<string, string>([[ITEM, GROUP]])
  const accepted: Sent[] = []
  const judge = (op: Sent): string | null => {
    const patchGroup = (op.patch as { groupId?: string } | undefined)?.groupId
    if (patchGroup) groupOf.set(op.entityId, patchGroup)
    const group = device.server.groups.get(groupOf.get(op.entityId) ?? "")
    const value = (op.patch as { name?: string } | undefined)?.name
    const envelope = value === undefined ? null : parseE1Envelope(value)
    if (!group?.isMember) return envelope?.scope === "group" ? "E2EE_KEY_OUTDATED" : null
    if (group.rotationNeeded) return "E2EE_GROUP_KEY_OUTDATED"
    if (value === undefined) return null
    if (!envelope) return group.state === "encrypted" ? "E2EE_PLAINTEXT_REJECTED" : null
    if (envelope.scope === "personal") return "E2EE_NOT_ALLOWED_IN_GROUP"
    return envelope.keyId === group.currentKeyId ? null : "E2EE_GROUP_KEY_OUTDATED"
  }
  device.push.mockImplementation(async ({ operations }) => ({
    serverTime: TIME,
    results: operations.map((op): SyncPushResult => {
      const reason = judge(op)
      if (reason) return { opId: op.opId, status: "rejected", reason } as SyncPushResult
      accepted.push(op)
      return { opId: op.opId, status: "applied" }
    }),
  }))
  return { accepted }
}

async function setup() {
  const device = await createGroupDevice(db)
  engine = device.engine
  return { ...device, ...strictServer(device) }
}
/** 版 1 の鍵を持つ、切り替え済みのグループ */
async function encrypted() {
  const device = await setup()
  const key = generateGroupKey(GROUP, 1)
  await device.server.putKey(key, "self")
  await device.receive()
  return { ...device, key }
}
/** 版 2 に入れ替わる。by が none なら、この端末にはまだ届いていない */
async function rotate(device: Device, key: GroupKey, by: "sealed" | "none" = "sealed") {
  const next = generateGroupKey(GROUP, 2)
  await device.server.putKey(next, by, key)
  return next
}
const egg = { name: "卵", quantity: 1, tagIds: [] as string[], groupId: GROUP }
const queue = () => db.syncQueue.orderBy("seq").toArray()
const statuses = async () => (await queue()).map(({ status }) => status)
const nameOf = (key: GroupKey, op: Sent) => openRow(key, "items", op.entityId, (op.patch as { name: string }).name)
const serverItem = (name: string, over = {}) => ({
  id: ITEM, name, quantity: 1, memo: null, tagIds: [], groupId: GROUP, createdAt: TIME, updatedAt: TIME, deletedAt: null, purchasedAt: null, ...over,
})

beforeEach(() => {
  db = new ShoppingMemosDB(`group-queue-${crypto.randomUUID()}`)
})
afterEach(async () => {
  await engine.stop()
  vi.restoreAllMocks()
  await db.delete()
})

describe("鍵の入れ替え", () => {
  // Scenario: オフラインで積んだ変更は新しい鍵で送り直される
  it("オフラインで積んだ変更は、1 回の同期で、版 2 の鍵で新しい ID・元の時刻のまま送り直す", async () => {
    const device = await encrypted()
    await createItem(device.store, egg)
    const [before] = await queue()
    const next = await rotate(device, device.key)
    await engine.sync()
    expect(device.accepted).toHaveLength(1)
    const [sent] = device.accepted
    expect(await nameOf(next, sent)).toBe("卵")
    expect(sent.opId).not.toBe(before.id)
    expect(sent).toMatchObject({ entityId: before.entityId, type: "create", clientTime: before.clientTime })
    expect(await queue()).toEqual([])
  })

  // Scenario: 鍵の入れ替えの間に変えた名前は失われない
  it("鍵が閉じたまま同期しても変えた名前は残り、開くと版 2 の鍵で送る", async () => {
    const device = await encrypted()
    await device.receive({ items: [serverItem(await groupValue(device.key, { table: "items", column: "name", rowId: ITEM }, "卵"))] })
    await updateItem(device.store, { id: ITEM, name: "有精卵" })
    device.close()
    const next = await rotate(device, device.key)
    await engine.sync()
    expect(await statuses()).toEqual(["waitingForKey"])
    expect(device.accepted).toEqual([])
    expect(engine.getState()).toMatchObject({ pendingCount: 1, failedCount: 0 })

    device.open()
    await engine.sync()
    expect(await nameOf(next, device.accepted[0])).toBe("有精卵")
    expect(await queue()).toEqual([])
  })

  it("鎖で開ける限り、2 つ前の鍵の値も、続けて積んだ値も、順のまま包み直す", async () => {
    const device = await encrypted()
    const item = await createItem(device.store, egg)
    await db.syncQueue.toCollection().modify({ status: "waitingForKey" })
    await updateItem(device.store, { id: item.id, name: "有精卵" })
    const next = await rotate(device, device.key)
    const third = generateGroupKey(GROUP, 3)
    await device.server.putKey(third, "sealed", next)
    await engine.sync()
    expect(await Promise.all(device.accepted.map((op) => nameOf(third, op)))).toEqual(["卵", "有精卵"])
    expect(device.accepted.map(({ type }) => type)).toEqual(["create", "update"])
  })

  it("入れ替えを待つグループでは、値のない変更も待たせ、済んだら鍵が閉じていても送る", async () => {
    const device = await encrypted()
    await device.receive({ items: [serverItem(await groupValue(device.key, { table: "items", column: "name", rowId: ITEM }, "卵"))] })
    device.server.groups.get(GROUP)!.rotationNeeded = true
    await deleteItem(device.store, ITEM)
    await engine.sync()
    expect(await statuses()).toEqual(["waitingForKey"])
    device.server.groups.get(GROUP)!.rotationNeeded = false
    device.close()
    await engine.sync()
    expect(device.accepted.map(({ type }) => type)).toEqual(["delete"])
  })

  it("状態を取り直せない間は待たせたままにし、送り直しも繰り返さない。取れたら送る", async () => {
    const device = await encrypted()
    await createItem(device.store, egg)
    await rotate(device, device.key)
    device.server.api.getState.mockRejectedValue(new Error("network"))
    device.push.mockClear()
    await engine.sync()
    expect(device.push).toHaveBeenCalledTimes(1)
    expect(await statuses()).toEqual(["waitingForKey"])
    device.push.mockClear()
    await engine.sync()
    expect(device.push).not.toHaveBeenCalled()
    device.server.api.getState.mockReset().mockImplementation(async () => {
      const group = device.server.groups.get(GROUP)!
      return { ...group, chain: group.chain.map((link) => ({ ...link })) }
    })
    await engine.sync()
    expect(device.accepted).toHaveLength(1)
  })

  it("サーバーが断り続けても、1 回の同期で送る回数には限りがあり、変更は残る", async () => {
    const device = await encrypted()
    await createItem(device.store, egg)
    device.push.mockImplementation(async ({ operations }) => ({
      serverTime: TIME,
      results: operations.map(({ opId }) => ({ opId, status: "rejected", reason: "E2EE_GROUP_KEY_OUTDATED" }) as SyncPushResult),
    }))
    device.push.mockClear()
    await engine.sync()
    expect(device.push.mock.calls.length).toBeLessThanOrEqual(4)
    expect(await statuses()).toEqual(["waitingForKey"])
  })

  it("答えの届かなかった操作は同じ ID で送り直し、前に断られていたと分かったら包み直す", async () => {
    const device = await encrypted()
    await createItem(device.store, egg)
    const [{ id }] = await queue()
    await db.syncQueue.update(id, { attempted: true })
    const next = await rotate(device, device.key)
    const strict = device.push.getMockImplementation()!
    device.push.mockClear()
    device.push.mockImplementationOnce(async () => ({
      serverTime: TIME,
      results: [{ opId: id, status: "duplicate", reason: "rejected:E2EE_GROUP_KEY_OUTDATED" }],
    }) as never)
    device.push.mockImplementation(strict)
    await engine.sync()
    expect(device.push.mock.calls[0][0].operations[0].opId).toBe(id)
    expect(await nameOf(next, device.accepted[0])).toBe("卵")
    expect(device.accepted[0].opId).not.toBe(id)
  })
})

describe("切り替えと鍵待ち", () => {
  /** 平文のグループで積んだ後に、切り替え済みになった */
  async function switched(by: "sealed" | "none") {
    const device = await setup()
    device.server.addPlain(GROUP)
    await device.receive()
    await createItem(device.store, egg)
    const key = generateGroupKey(GROUP, 1)
    await device.server.putKey(key, by)
    return { ...device, key }
  }

  // Scenario: 切り替えの前に積んだ平文の変更は失われない
  it("平文で積んだ変更は、今の鍵の e1.g で送られる", async () => {
    const device = await switched("sealed")
    await engine.sync()
    expect(await nameOf(device.key, device.accepted[0])).toBe("卵")
    expect(await queue()).toEqual([])
  })

  // Scenario: 鍵待ちのグループの変更は、個人の同期を止めない
  it("鍵待ちのグループの変更の後に作った個人の「米」は送られ、グループの変更は未送信のまま残る", async () => {
    const device = await switched("none")
    await createItem(device.store, { name: "米", quantity: 1, tagIds: [] })
    await engine.sync()
    const rice = await openRow(device.personal, "items", device.accepted[0].entityId, (device.accepted[0].patch as { name: string }).name)
    expect([device.accepted.length, rice]).toEqual([1, "米"])
    const left = await queue()
    expect(left).toMatchObject([{ status: "waitingForKey", groupId: GROUP }])
    expect(engine.getState()).toMatchObject({ pendingCount: 1, failedCount: 0, isOnline: true })

    // 同じグループの後の変更は追い越さず、サーバーの古い行でも上書きされない
    device.server.addPlain(OTHER_GROUP)
    await device.receive({ items: [serverItem("古い値", { id: left[0].entityId })] })
    expect((await db.items.get(left[0].entityId))?.name).toBe("卵")
    // 鍵が届いたら送る
    device.server.groups.delete(GROUP)
    await device.server.putKey(device.key, "sealed")
    await engine.sync()
    expect(await nameOf(device.key, device.accepted.at(-1)!)).toBe("卵")
  })

  it("切り替えを知っているグループには、サーバーが平文だと偽っても、積んだ平文を送らない", async () => {
    const device = await encrypted()
    await createItem(device.store, egg)
    await db.syncQueue.toCollection().modify((op) => void (op.patch!.name = "卵"))
    Object.assign(device.server.groups.get(GROUP)!, { state: "plain", currentKeyId: null, chain: [] })
    await engine.sync()
    await engine.sync()
    expect(JSON.stringify(device.push.mock.calls)).not.toContain("卵")
  })
})

describe("所属から外れたグループ", () => {
  it("グループが消えたら、待たせた変更を個人の鍵で包み直して、個人の商品として送る", async () => {
    const device = await encrypted()
    await createItem(device.store, egg)
    await db.syncQueue.toCollection().modify({ status: "waitingForKey" })
    device.server.groups.get(GROUP)!.isMember = false
    await engine.sync()
    expect(device.accepted).toHaveLength(1)
    const [{ entityId, patch }] = device.accepted
    expect(patch).not.toHaveProperty("groupId")
    expect(await openRow(device.personal, "items", entityId, (patch as { name: string }).name)).toBe("卵")
  })

  it("個人の行になった商品の変更が断られても、鍵が閉じていて個人の同期は止まらず、開くと送る", async () => {
    const device = await encrypted()
    await device.receive({ items: [serverItem(await groupValue(device.key, { table: "items", column: "name", rowId: ITEM }, "卵"))] })
    await updateItem(device.store, { id: ITEM, name: "有精卵" })
    device.server.groups.get(GROUP)!.isMember = false
    device.close()
    await engine.sync()
    expect(await statuses()).toEqual(["waitingForKey"])
    expect(device.pull).toHaveBeenCalled()
    expect(engine.getState().lastSyncAt).not.toBeNull()
    device.open()
    await engine.sync()
    const [{ entityId, patch }] = device.accepted
    expect(await openRow(device.personal, "items", entityId, (patch as { name: string }).name)).toBe("有精卵")
  })

  it("抜けたグループの変更だけを、送信できなかった変更にする", async () => {
    const device = await encrypted()
    await createItem(device.store, egg)
    await db.syncQueue.toCollection().modify({ status: "waitingForKey" })
    await createItem(device.store, { name: "米", quantity: 1, tagIds: [] })
    // 抜けた人の包みは、サーバーから消える
    device.server.groups.delete(GROUP)
    await engine.sync()
    expect(await queue()).toMatchObject([{ status: "failed", lastError: "forbidden", groupId: GROUP }])
    expect(device.accepted).toHaveLength(1)
  })
})

describe("行が端末から消えた後の変更", () => {
  it.each([
    ["今の版", {}],
    ["グループの ID を付けない前の版", { groupId: undefined }],
    ["グループの印も付けない古い版", { groupId: undefined, groupScoped: undefined }],
  ])("鍵待ちのまま抜けたグループの平文の変更（%sのアプリが積んだもの）は送らず、送信できなかった変更にする", async (_, stamp) => {
    const device = await setup()
    device.server.addPlain(GROUP)
    await device.receive({ items: [serverItem("卵")] })
    await updateItem(device.store, { id: ITEM, name: "有精卵" })
    await db.syncQueue.toCollection().modify(stamp)
    // 切り替え済みになったが、この端末には鍵が届いていない
    await device.server.putKey(generateGroupKey(GROUP, 1), "none")
    await device.receive()
    device.server.groups.delete(GROUP)
    device.push.mockClear()
    await engine.sync()
    await engine.sync()
    expect(await db.items.get(ITEM)).toBeUndefined()
    expect(device.push).not.toHaveBeenCalled()
    expect(await queue()).toMatchObject([
      { status: "failed", lastError: "forbidden", groupId: GROUP, patch: { name: "有精卵" } },
    ])
  })
})

describe("端末がまだ状態を知らないグループ", () => {
  /** 前の版のアプリが、平文のグループの行と変更を残した DB */
  async function leftByOldApp() {
    const device = await setup()
    await db.items.add({ id: ITEM, name: "有精卵", quantity: 1, tagIds: [], groupId: GROUP, createdAt: new Date(TIME), updatedAt: new Date(TIME) })
    await db.syncQueue.add({
      id: crypto.randomUUID(), seq: 1, entity: "item", entityId: ITEM, type: "update", patch: { name: "有精卵" },
      clientTime: TIME, status: "pending", retryCount: 0, groupScoped: true,
    } as SyncQueueItem)
    return device
  }

  it("切り替え済みになっていたら、平文を一度も送らずに状態と鍵を取り、今の鍵で送る", async () => {
    const device = await leftByOldApp()
    const key = generateGroupKey(GROUP, 1)
    await device.server.putKey(key, "self")
    await engine.sync()
    expect(await nameOf(key, device.accepted[0])).toBe("有精卵")
    expect(JSON.stringify(device.push.mock.calls)).not.toContain("有精卵")
    expect(await queue()).toEqual([])
  })

  it("平文のままなら、状態を 1 回確かめて、今までどおり送る", async () => {
    const device = await leftByOldApp()
    device.server.addPlain(GROUP)
    await engine.sync()
    await engine.sync()
    expect(device.accepted.map(({ patch }) => patch)).toEqual([{ name: "有精卵" }])
    expect(device.server.api.getState).toHaveBeenCalledTimes(1)
  })

  it("状態を取れなければ、待たせたまま残す", async () => {
    const device = await leftByOldApp()
    await device.server.putKey(generateGroupKey(GROUP, 1), "none")
    device.server.api.getState.mockRejectedValue(new Error("network"))
    await engine.sync()
    expect(device.accepted).toEqual([])
    expect(engine.getState()).toMatchObject({ pendingCount: 1, failedCount: 0 })
    expect((await db.items.get(ITEM))?.name).toBe("有精卵")
  })

  it.each([
    ["切り替わりを知らないまま", false],
    ["平文を送って断られた後に", true],
  ])("%s消えていたら、個人の商品の変更として送る", async (_, isRefused) => {
    const device = await leftByOldApp()
    // 前の版のアプリも、所属グループは覚えている（pull で行が消える）
    await setMeta(db, "groupIds", [GROUP])
    const putKey = () => device.server.putKey(generateGroupKey(GROUP, 1), "self")
    if (isRefused) {
      // 状態を確かめたときは平文で、送るまでの間に切り替わって消えた
      device.server.addPlain(GROUP)
      device.push.mockImplementationOnce(async ({ operations }) => {
        await putKey()
        device.server.groups.get(GROUP)!.isMember = false
        return {
          serverTime: TIME,
          results: operations.map(({ opId }) => ({ opId, status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" }) as SyncPushResult),
        }
      })
    } else {
      await putKey()
      device.server.groups.get(GROUP)!.isMember = false
    }
    await engine.sync()
    await engine.sync()
    expect(device.accepted).toHaveLength(1)
    const [{ entityId, patch }] = device.accepted
    expect(await openRow(device.personal, "items", entityId, (patch as { name: string }).name)).toBe("有精卵")
    expect(await queue()).toEqual([])
    if (!isRefused) expect(JSON.stringify(device.push.mock.calls)).not.toContain("有精卵")
  })
})

describe("同じ商品に、送信できなかった変更が残っているとき", () => {
  /** グループが消えて、同じ商品に failed の変更が 1 件残る */
  async function withFailed(write: (device: Device) => Promise<unknown>) {
    const device = await encrypted()
    await device.receive({ items: [serverItem(await groupValue(device.key, { table: "items", column: "name", rowId: ITEM }, "卵"))] })
    await updateItem(device.store, { id: ITEM, name: "古い変更" })
    await db.syncQueue.toCollection().modify({ status: "failed", lastError: "conflict" })
    device.server.groups.get(GROUP)!.rotationNeeded = true
    await write(device)
    await engine.sync()
    expect(await statuses()).toEqual(["failed", "waitingForKey"])
    device.server.groups.get(GROUP)!.isMember = false
    await device.receive()
    return device
  }

  it("消えたグループの商品の名前の変更を、個人の変更として送る", async () => {
    const device = await withFailed(({ store }) => updateItem(store, { id: ITEM, name: "玄米" }))
    const [{ entityId, patch }] = device.accepted
    expect(await openRow(device.personal, "items", entityId, (patch as { name: string }).name)).toBe("玄米")
    expect(await statuses()).toEqual(["failed"])
  })

  it("値のない変更（削除）も 1 回だけ送り、同期が終わる", async () => {
    const device = await withFailed(({ store }) => deleteItem(store, ITEM))
    expect(device.accepted.map(({ type }) => type)).toEqual(["delete"])
    expect(await statuses()).toEqual(["failed"])
    expect(engine.getState().isSyncing).toBe(false)
  })
})

describe("同期の途中で鍵が閉じる", () => {
  it("消えたグループの変更も、送信できなかった変更にせずに待たせ、開くと送る", async () => {
    const device = await encrypted()
    await device.server.putKey(generateGroupKey(OTHER_GROUP, 1), "self")
    await device.receive()
    await createItem(device.store, egg)
    await createItem(device.store, { ...egg, name: "塩", groupId: OTHER_GROUP })
    await db.syncQueue.toCollection().modify({ status: "waitingForKey" })
    device.server.groups.get(GROUP)!.isMember = false
    await device.keyring.observe(...device.server.pulled())
    await device.keyring.refresh()
    await db.items.clear()
    device.server.api.getState.mockImplementationOnce(async () => {
      device.close()
      throw new Error("network")
    })
    await engine.sync()
    // 「塩」はもう今の鍵の値なので、状態を確かめ直せれば、鍵が閉じていても送れる
    expect(await queue()).toMatchObject([{ status: "waitingForKey", groupId: GROUP }])
    device.open()
    await engine.sync()
    expect(device.accepted).toHaveLength(2)
    expect(await queue()).toEqual([])
  })
})

describe("サーバーの偽り", () => {
  it("個人の商品にグループの ID を付けても、積んだ個人の値をグループの鍵で包み直さない", async () => {
    const device = await encrypted()
    const secret = await encryptValue(device.personal, { table: "items", column: "name", rowId: ITEM }, "薬")
    await db.items.add({ id: ITEM, name: secret, quantity: 1, tagIds: [], groupId: GROUP, createdAt: new Date(TIME), updatedAt: new Date(TIME) })
    await db.syncQueue.add({
      id: crypto.randomUUID(), seq: 1, entity: "item", entityId: ITEM, type: "update", patch: { name: secret },
      clientTime: TIME, status: "pending", retryCount: 0,
    } as SyncQueueItem)
    device.push.mockClear()
    await engine.sync()
    expect(device.push).not.toHaveBeenCalled()
    expect(await queue()).toMatchObject([{ status: "failed", patch: { name: secret } }])
  })

  it("別のグループの行にされた変更は、そのグループの鍵で包み直さない", async () => {
    const device = await encrypted()
    await createItem(device.store, egg)
    await device.server.putKey(generateGroupKey(OTHER_GROUP, 1), "self")
    await device.keyring.observe(...device.server.pulled())
    await device.keyring.refresh()
    await db.items.toCollection().modify({ groupId: OTHER_GROUP })
    device.push.mockClear()
    await engine.sync()
    expect(device.push).not.toHaveBeenCalled()
    expect(await statuses()).toEqual(["failed"])
  })

  it("積んだ平文の変更の行を、鍵を持つ別のグループの行にされても、そのグループの鍵で送らない", async () => {
    const device = await encrypted()
    await db.items.add({ id: ITEM, name: "薬", quantity: 1, tagIds: [], groupId: GROUP, createdAt: new Date(TIME), updatedAt: new Date(TIME) })
    await db.syncQueue.add({
      id: crypto.randomUUID(), seq: 1, entity: "item", entityId: ITEM, type: "update", patch: { name: "薬" },
      clientTime: TIME, status: "pending", retryCount: 0, groupId: OTHER_GROUP, groupScoped: true,
    } as SyncQueueItem)
    device.push.mockClear()
    await engine.sync()
    expect(device.push).not.toHaveBeenCalled()
    expect(await queue()).toMatchObject([{ status: "failed", groupId: OTHER_GROUP, patch: { name: "薬" } }])
  })

  it("壊れた値の変更だけが送信できなかった変更になり、後の変更は送る", async () => {
    const device = await encrypted()
    await createItem(device.store, egg)
    await db.syncQueue.toCollection().modify((op) => void (op.patch!.name = `e1.g${device.key.keyId}.${"A".repeat(60)}`))
    await createItem(device.store, { ...egg, name: "塩" })
    const next = await rotate(device, device.key)
    await engine.sync()
    expect(await statuses()).toEqual(["failed"])
    expect(await nameOf(next, device.accepted[0])).toBe("塩")
  })
})
