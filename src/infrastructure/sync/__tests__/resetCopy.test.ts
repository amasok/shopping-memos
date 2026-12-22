// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ShoppingMemosDB, SyncQueueItem } from "@/lib/db"
import { getMeta, setMeta } from "@/lib/db/meta"
import { deleteUserDb, getUserDb } from "@/lib/db/userDb"
import type { MergeInput } from "@/lib/merge/mergePayload"
import { createFakeKeys, createFakeServer } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import { createE2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import { openRecord, UNREADABLE_TEXT } from "@/modules/e2ee/application/client/recordCipher"
import type { SyncPullOutput, SyncPushInput } from "@/shared/schemas/sync"
import { newValueKey } from "@/test/valueKey"
import {
  readResetCopy,
  readResetCopyView,
  refreshResetCopy,
  requestResetWithCopy,
  ResetCopySaveError,
  ResetCopyUnresolvedError,
  resolveResetCopy,
  restoreResetCopy,
  retirePersonalData,
  retireUserData,
  saveResetCopy,
  settleResetCopy,
  type ResetCopyTransport,
} from "../resetCopy"
import { sealLocalRows } from "../personalValues"
import { SyncEngine } from "../SyncEngine"

/** 作り直しの端末の写しと書き戻し（#299 の 3.7） */
const USER = "11111111-1111-4111-8111-111111111111"
const OTHER = "33333333-3333-4333-8333-333333333333"
const GROUP = "22222222-2222-4222-8222-222222222222"
const TIME = new Date("2026-12-22T10:00:00.000Z")
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const [TAG, ITEM, LIST, LIST_ITEM] = [uuid(1), uuid(2), uuid(3), uuid(4)]
const [GROUP_ITEM, GROUP_LIST, GROUP_LIST_ITEM] = [uuid(5), uuid(6), uuid(7)]

let db: ShoppingMemosDB
const at = { createdAt: TIME, updatedAt: TIME }
const item = (id: string, name: string, over = {}) => ({ id, name, quantity: 1, tagIds: [] as string[], ...at, ...over })
const op = (n: number, over: Partial<SyncQueueItem>): SyncQueueItem =>
  ({
    id: uuid(100 + n), seq: n, entity: "item", entityId: ITEM, type: "update", patch: { name: `e1.p1.${"A".repeat(64)}` },
    clientTime: TIME.toISOString(), status: "pending", retryCount: 0, createdAt: TIME, ...over,
  }) as SyncQueueItem

async function seed() {
  await db.tags.add({ id: TAG, name: "食品", ...at })
  await db.items.bulkAdd([item(ITEM, "牛乳", { tagIds: [TAG], memo: "低脂肪" }), item(GROUP_ITEM, "みんなの卵", { groupId: GROUP })])
  await db.lists.bulkAdd([
    { id: LIST, name: "週末", status: "active", location: "駅前", ...at },
    { id: GROUP_LIST, name: "家族", status: "active", groupId: GROUP, ...at },
  ] as never)
  await db.listItems.bulkAdd([
    { ...item(LIST_ITEM, "パン"), listId: LIST, checked: false },
    // 親がグループのリストなので、グループの商品
    { ...item(GROUP_LIST_ITEM, "肉"), listId: GROUP_LIST, checked: false },
  ] as never)
}
const personalCounts = async () =>
  [
    await db.tags.count(),
    await db.items.filter((row) => !row.groupId).count(),
    await db.lists.filter((row) => !row.groupId).count(),
    await db.listItems.where("id").equals(LIST_ITEM).count(),
  ].reduce((a, b) => a + b, 0)

const newKey = newValueKey
/** 作り直す前の世代の鍵 */
const oldKey = await newKey(1)
const resetAt = new Date("2026-12-29T10:00:00.000Z")
const status = (generation: number, resetExecuteAfter: Date | null) => ({
  getKeySet: vi.fn(async () => ({ generation, resetExecuteAfter })),
})

/** sync.merge の代わり。届いた値を覚える。fail は、届ける前に落とす */
function mergeServer(generation = 2) {
  const received: MergeInput[] = []
  const transport = {
    getKeySet: vi.fn(async () => ({ generation, resetExecuteAfter: null })),
    getTags: vi.fn(async () => [] as { id: string; name: string }[]),
    merge: vi.fn<ResetCopyTransport["merge"]>(async (data) => {
      received.push(data)
      return { mergeResult: { notImportedCount: 0 }, idMappings: [] }
    }),
  }
  return { received, transport }
}

beforeEach(() => {
  db = getUserDb(USER)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await deleteUserDb(USER)
  await deleteUserDb(OTHER)
})

/** 申し込み → 実行（ほかの端末か、この端末で）まで進める */
async function copyThenRetire(readable = true) {
  await seed()
  await requestResetWithCopy(
    USER,
    { key: oldKey, withoutCopy: false, request: async () => {}, isRefused: () => false },
    status(1, resetAt)
  )
  await retirePersonalData(db, USER, 2, readable ? oldKey : null)
}

describe("申し込みの時の写し", () => {
  it("個人の行だけを、端末だけの取り出せない鍵で暗号化して残す", async () => {
    await seed()
    await saveResetCopy(db, USER, oldKey)
    const copy = (await readResetCopy(db))!
    expect(copy).toMatchObject({ phase: "preparing", generation: 1, rowCount: 4 })
    expect(copy.key.extractable).toBe(false)
    const raw = JSON.stringify(await db.keyStore.toArray()) + new TextDecoder().decode(copy.sealed as never)
    for (const name of ["牛乳", "食品", "週末", "パン", "みんなの卵"]) expect(raw).not.toContain(name)
  })

  it("申し込みが届いたら待ちになり、断られたら写しを消し、通信が切れて分からなければ残す", async () => {
    await seed()
    const request = (work: () => Promise<unknown>, refused: boolean, api: ReturnType<typeof status>) =>
      requestResetWithCopy(USER, { key: oldKey, withoutCopy: false, request: work, isRefused: () => refused }, api)
    const offline = { getKeySet: vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))) }

    await expect(request(async () => Promise.reject(new Error("COOLDOWN")), true, status(1, null))).rejects.toThrow("COOLDOWN")
    expect(await readResetCopy(db)).toBeNull()

    await expect(request(async () => Promise.reject(new TypeError("x")), false, offline as never)).rejects.toThrow("x")
    expect((await readResetCopy(db))?.phase).toBe("preparing")

    await request(async () => {}, false, status(1, resetAt))
    expect((await readResetCopy(db))?.phase).toBe("waiting")
    expect(await personalCounts()).toBe(4)
  })

  it("サーバーに頼む前に写しが端末にある（途中で閉じても残る）", async () => {
    await seed()
    let during: unknown
    await requestResetWithCopy(
      USER,
      { key: oldKey, withoutCopy: false, isRefused: () => false, request: async () => (during = await readResetCopyView(USER)) },
      status(1, resetAt)
    )
    expect(during).toMatchObject({ phase: "preparing", rowCount: 4 })
  })

  it("写しを置けなければ申し込まず、写しを残さないと選べば申し込める", async () => {
    await seed()
    const request = vi.fn(async () => {})
    const put = vi.spyOn(db.keyStore, "put").mockRejectedValue(new DOMException("full", "QuotaExceededError"))
    const options = { key: oldKey, withoutCopy: false, request, isRefused: () => false }
    await expect(requestResetWithCopy(USER, options, status(1, resetAt))).rejects.toBeInstanceOf(ResetCopySaveError)
    expect(request).not.toHaveBeenCalled()
    await requestResetWithCopy(USER, { ...options, withoutCopy: true }, status(1, resetAt))
    expect(request).toHaveBeenCalledTimes(1)
    put.mockRestore()
  })

  it("前の作り直しのデータを書き戻していなければ、申し込ませない", async () => {
    await copyThenRetire()
    const request = vi.fn()
    await expect(
      requestResetWithCopy(USER, { key: await newKey(2), withoutCopy: false, request, isRefused: () => false }, status(2, null))
    ).rejects.toBeInstanceOf(ResetCopyUnresolvedError)
    expect(request).not.toHaveBeenCalled()
    expect((await readResetCopy(db))?.rowCount).toBe(4)
  })
})

describe("申し込みを待つ間", () => {
  const waiting = async () => {
    await seed()
    await saveResetCopy(db, USER, oldKey)
    await settleResetCopy(db, status(1, resetAt))
  }

  it("取り消されたら写しを消し、期限切れや、分からないときは残す", async () => {
    await waiting()
    // 期限切れでは、申し込みの日付が残る
    await settleResetCopy(db, status(1, new Date("2020-01-01")))
    await settleResetCopy(db, { getKeySet: async () => ({ generation: 1 }) })
    await settleResetCopy(db, { getKeySet: async () => null })
    expect((await readResetCopy(db))?.phase).toBe("waiting")
    await settleResetCopy(db, status(1, null))
    expect(await readResetCopy(db)).toBeNull()
  })

  it("申し込みの後の追加と削除も写しに入る", async () => {
    await waiting()
    await db.items.delete(ITEM)
    await db.items.add(item(uuid(20), "豆腐"))
    await refreshResetCopy(db, USER, await newKey(1), status(1, resetAt))
    await retirePersonalData(db, USER, 2, null)
    const { received, transport } = mergeServer()
    const key = await newKey(2)
    await restoreResetCopy(db, USER, key, false, transport)
    expect(received[0].items.map((row) => row.id)).toEqual([uuid(20)])
  })

  it("端末の行が空になっても、待っている写しは消さない", async () => {
    await waiting()
    await Promise.all([db.items.clear(), db.tags.clear(), db.lists.clear(), db.listItems.clear()])
    await refreshResetCopy(db, USER, await newKey(1), status(1, resetAt))
    expect((await readResetCopy(db))?.rowCount).toBe(4)
  })
})

describe("世代が変わった端末の片づけ", () => {
  it("個人の行・個人の変更・前の鍵を消し、グループの行と変更は残す", async () => {
    await seed()
    await setMeta(db, "dataGeneration", 1)
    await setMeta(db, "cursor", "c1")
    await db.syncQueue.bulkAdd([op(1, {}), op(2, { entityId: GROUP_ITEM, patch: { name: "卵", groupId: GROUP }, groupScoped: true })])
    await db.keyStore.put({ id: "key", generation: 1, method: "prf", dataKey: (await newKey(1)).key, lastUsedAt: 0 })
    await retirePersonalData(db, USER, 2, oldKey)
    expect(await personalCounts()).toBe(0)
    expect(await db.items.get(GROUP_ITEM)).toBeDefined()
    expect(await db.listItems.get(GROUP_LIST_ITEM)).toBeDefined()
    expect((await db.syncQueue.toArray()).map((o) => o.entityId)).toEqual([GROUP_ITEM])
    expect(await db.keyStore.get("key")).toBeUndefined()
    expect(await getMeta(db, "cursor")).toBeUndefined()
    // 自分で申し込んでいない端末では、書き戻すかを聞く
    expect(await readResetCopy(db)).toMatchObject({ phase: "ask", rowCount: 4 })
  })

  it("鍵が閉じていて読めない行は、写さずに消す", async () => {
    await seed()
    await setMeta(db, "dataGeneration", 1)
    await retirePersonalData(db, USER, 2, null)
    expect(await personalCounts()).toBe(0)
    expect(await readResetCopy(db)).toBeNull()
  })

  it("鍵が閉じていても、申し込みの時の写しがあれば書き戻しに進む", async () => {
    await copyThenRetire(false)
    expect(await readResetCopy(db)).toMatchObject({ phase: "restore", rowCount: 4 })
  })

  it("同じ世代では何もせず、二度片づけても写しは変わらない", async () => {
    await seed()
    await retirePersonalData(db, USER, 1, oldKey)
    await retirePersonalData(db, USER, 1, oldKey)
    expect(await personalCounts()).toBe(4)
    await retirePersonalData(db, USER, 2, oldKey)
    const { revision } = (await readResetCopy(db))!
    await db.items.add(item(uuid(20), "新しい世代の商品"))
    await retirePersonalData(db, USER, 2, oldKey)
    expect((await readResetCopy(db))?.revision).toBe(revision)
    expect(await db.items.get(uuid(20))).toBeDefined()
  })

  it("写しを置けなければ、行を消さずに失敗する", async () => {
    await seed()
    await setMeta(db, "dataGeneration", 1)
    const put = vi.spyOn(db.keyStore, "put").mockRejectedValue(new DOMException("full", "QuotaExceededError"))
    await expect(retirePersonalData(db, USER, 2, oldKey)).rejects.toThrow()
    put.mockRestore()
    expect(await personalCounts()).toBe(4)
    expect(await getMeta(db, "dataGeneration")).toBe(1)
  })

  it("読めない値の行は写さない", async () => {
    await seed()
    await db.items.update(ITEM, { name: UNREADABLE_TEXT })
    await setMeta(db, "dataGeneration", 1)
    await retirePersonalData(db, USER, 2, oldKey)
    expect((await readResetCopy(db))?.rowCount).toBe(3)
  })

  it("暗号化の間に別のタブが足した行も写しに入る", async () => {
    await seed()
    await setMeta(db, "dataGeneration", 1)
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args) => {
      await db.items.add(item(uuid(20), "豆腐"))
      return encrypt(...args)
    })
    await retirePersonalData(db, USER, 2, oldKey)
    expect((await readResetCopy(db))?.rowCount).toBe(5)
    expect(await personalCounts()).toBe(0)
  })

  it("書き戻す前にもう一度作り直されても、前の写しと新しい行の両方が残る", async () => {
    await copyThenRetire()
    await db.items.add(item(uuid(20), "豆腐"))
    await retirePersonalData(db, USER, 3, oldKey)
    expect(await readResetCopy(db)).toMatchObject({ phase: "restore", generation: 2, rowCount: 5 })
  })

  it("DB のない利用者には DB を作らず、ほかの利用者の DB には触れない", async () => {
    await seed()
    await setMeta(db, "dataGeneration", 1)
    await retireUserData(OTHER, 2, oldKey)
    expect(await personalCounts()).toBe(4)
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain(getUserDb(OTHER).name)
  })
})

describe("端末の行が e1 のとき（段階 4）", () => {
  const rawItems = async () => JSON.stringify(await db.items.toArray())

  it("前の世代の鍵で解いて写し、新しい世代の e1 で書き戻す。グループの行には触れない", async () => {
    await seed()
    await sealLocalRows(db, oldKey)
    expect(await rawItems()).not.toContain("牛乳")
    const before = await db.items.toArray()
    await requestResetWithCopy(
      USER,
      { key: oldKey, withoutCopy: false, request: async () => {}, isRefused: () => false },
      status(1, resetAt)
    )
    expect((await readResetCopy(db))?.rowCount).toBe(4)
    // 写しても、端末の行は e1 のまま
    expect(await db.items.toArray()).toEqual(before)
    await retirePersonalData(db, USER, 2, oldKey)
    expect((await db.items.toArray()).map((row) => row.name)).toEqual(["みんなの卵"])

    const { received, transport } = mergeServer()
    const key = await newKey(2)
    await restoreResetCopy(db, USER, key, false, transport)
    expect(await openRecord(key, "items", ITEM, { ...received[0].items[0] }, true)).toMatchObject({ name: "牛乳", memo: "低脂肪" })
    expect(JSON.stringify(received)).not.toMatch(/e1\.p1\./)
  })

  it("書き換えの途中（平文と e1 が混ざる）で作り直しに気づいても、全部を写す", async () => {
    await seed()
    await setMeta(db, "dataGeneration", 1)
    await db.items.add(item(uuid(20), "豆腐"))
    await sealLocalRows(db, oldKey)
    await db.items.update(uuid(20), { name: "絹豆腐" })
    await retirePersonalData(db, USER, 2, oldKey)
    expect(await readResetCopy(db)).toMatchObject({ phase: "ask", rowCount: 5 })
    await resolveResetCopy(USER, (await readResetCopyView(USER))!, "restore")
    const { received, transport } = mergeServer()
    const key = await newKey(2)
    await restoreResetCopy(db, USER, key, false, transport)
    const names = await Promise.all(received[0].items.map(async (row) => (await openRecord(key, "items", row.id, { ...row }, true)).name))
    expect(names.sort()).toEqual(["牛乳", "絹豆腐"].sort())
  })

  it("鍵が閉じていれば解けないので、申し込みの時の写しを使い、行だけを消す", async () => {
    await seed()
    await sealLocalRows(db, oldKey)
    await saveResetCopy(db, USER, oldKey)
    await settleResetCopy(db, status(1, resetAt))
    await retirePersonalData(db, USER, 2, null)
    expect(await personalCounts()).toBe(0)
    expect(await readResetCopy(db)).toMatchObject({ phase: "restore", rowCount: 4 })
  })
})

describe("書き戻し", () => {
  it("新しい世代の e1 で ID を変えずに送り、届いたら写しと端末だけの鍵を消す", async () => {
    await copyThenRetire()
    const { received, transport } = mergeServer()
    const key = await newKey(2)
    await restoreResetCopy(db, USER, key, false, transport)
    const sent = received[0]
    expect(sent.items).toHaveLength(1)
    expect(sent.items[0]).toMatchObject({ id: ITEM, tagIds: [TAG], createdAt: TIME.toISOString() })
    expect(await openRecord(key, "items", ITEM, { ...sent.items[0] }, true)).toMatchObject({ name: "牛乳", memo: "低脂肪" })
    expect(await openRecord(key, "shopping_lists", LIST, { ...sent.lists[0] }, true)).toMatchObject({ name: "週末", location: "駅前" })
    expect(await openRecord(key, "list_items", LIST_ITEM, { ...sent.listItems[0] }, true)).toMatchObject({ name: "パン" })
    expect(await openRecord(key, "tags", TAG, { ...sent.tags[0] }, true)).toMatchObject({ name: "食品" })
    for (const name of ["牛乳", "食品", "週末", "パン", "駅前", "低脂肪"]) expect(JSON.stringify(received)).not.toContain(name)
    expect(await db.keyStore.get("resetCopy")).toBeUndefined()
  })

  it("通信が切れたら写しを残し、次に最初から送り直す", async () => {
    await copyThenRetire()
    const { received, transport } = mergeServer()
    const key = await newKey(2)
    transport.merge.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await expect(restoreResetCopy(db, USER, key, false, transport)).rejects.toThrow("Failed to fetch")
    expect(await readResetCopy(db)).toMatchObject({ phase: "restore", rowCount: 4 })
    await restoreResetCopy(db, USER, key, false, transport)
    expect(received).toHaveLength(1)
    expect(await readResetCopy(db)).toBeNull()
  })

  it("一部が取り込めなければ写しを残して選んでもらい、もう一度書き戻せる", async () => {
    await copyThenRetire()
    const { transport } = mergeServer()
    const key = await newKey(2)
    transport.merge.mockResolvedValueOnce({ mergeResult: { notImportedCount: 1 } })
    await restoreResetCopy(db, USER, key, false, transport)
    const view = (await readResetCopyView(USER))!
    expect(view).toMatchObject({ phase: "failed", failedCount: 1, rowCount: 4 })
    // 選ぶまでは送らない
    await restoreResetCopy(db, USER, key, false, transport)
    expect(transport.merge).toHaveBeenCalledTimes(1)
    await resolveResetCopy(USER, view, "restore")
    await restoreResetCopy(db, USER, key, false, transport)
    expect(await readResetCopy(db)).toBeNull()
  })

  it("聞いている間（ask）と、前の世代の鍵では送らない", async () => {
    await seed()
    await setMeta(db, "dataGeneration", 1)
    await retirePersonalData(db, USER, 2, oldKey)
    const { transport } = mergeServer()
    await restoreResetCopy(db, USER, await newKey(2), false, transport)
    await resolveResetCopy(USER, (await readResetCopyView(USER))!, "restore")
    await restoreResetCopy(db, USER, await newKey(1), false, transport)
    expect(transport.merge).not.toHaveBeenCalled()
    expect((await readResetCopy(db))?.phase).toBe("restore")
  })

  it("見ていた写しが別のタブで変わっていたら、消さない", async () => {
    await copyThenRetire()
    const view = (await readResetCopyView(USER))!
    await db.items.add(item(uuid(20), "豆腐"))
    await retirePersonalData(db, USER, 3, oldKey)
    await resolveResetCopy(USER, view, "discard")
    expect((await readResetCopy(db))?.rowCount).toBe(5)
  })
})

describe("同期エンジンとのつながり", () => {
  async function setup(generation: number) {
    const server = createFakeServer()
    const device = await createFakeKeys(generation)
    server.state.keySet!.generation = generation
    const session = createE2eeSession({
      userId: USER,
      api: server.api,
      keys: device.keys,
      retire: (g, key) => retirePersonalData(db, USER, g, key),
    })
    const { received, transport } = mergeServer(generation)
    const push = vi.fn(async (input: SyncPushInput) => ({
      serverTime: TIME.toISOString(),
      results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })),
    }))
    const pull = vi.fn(
      async () =>
        ({
          changes: { tags: [], items: [], lists: [], listItems: [] },
          nextCursor: "c1", hasMore: false, serverTime: TIME.toISOString(), memberships: { groupIds: [GROUP] },
        }) as unknown as SyncPullOutput
    )
    const engine = new SyncEngine({
      db, transport: { push, pull }, e2ee: session, lockName: "x", locks: null, setTimer: () => 0, clearTimer: () => {},
      resetCopy: {
        restore: (key) => restoreResetCopy(db, USER, key, session.isMigrated(), transport),
        refresh: (key) => refreshResetCopy(db, USER, key, server.api),
      },
    })
    return { server, device, engine, push, pull, transport, received }
  }

  it("ほかの端末は世代の違いで作り直しに気づき、鍵を捨てて、書き戻すかを聞く状態になる", async () => {
    await seed()
    const { server, device, engine, push } = await setup(1)
    await engine.sync()
    await db.syncQueue.add(op(1, { patch: { name: "豆乳" } }))
    server.state.keySet = { ...server.state.keySet!, generation: 2, ready: false }
    push.mockImplementation(
      async (input) =>
        ({
          serverTime: TIME.toISOString(), e2eeGeneration: 2,
          results: input.operations.map((o) => ({ opId: o.opId, status: "rejected", reason: "E2EE_KEY_OUTDATED" })),
        }) as never
    )
    await engine.sync()
    expect(device.state.key).toBeNull()
    expect(await personalCounts()).toBe(0)
    expect(await db.syncQueue.count()).toBe(0)
    expect(await readResetCopy(db)).toMatchObject({ phase: "ask", rowCount: 4 })
    await engine.stop()
  })

  it("書き戻しが失敗し続けても、ほかの変更の同期は止めない", async () => {
    await copyThenRetire()
    const { engine, push, transport } = await setup(2)
    transport.merge.mockRejectedValue(new Error("rate limited"))
    await db.syncQueue.add(op(1, { type: "create", entityId: uuid(20), patch: { name: "豆腐", quantity: 1, tagIds: [] } }))
    await engine.sync()
    expect(push).toHaveBeenCalledTimes(1)
    expect((await readResetCopy(db))?.rowCount).toBe(4)
    await engine.stop()
  })

  it("写しの更新が容量不足で失敗しても、オフラインとは数えず、写しを残してまた試す", async () => {
    await seed()
    const { engine, server, pull } = await setup(1)
    await engine.sync()
    server.state.keySet = { ...server.state.keySet!, resetExecuteAfter: resetAt } as never
    await saveResetCopy(db, USER, oldKey)
    await settleResetCopy(db, status(1, resetAt))
    vi.spyOn(db.keyStore, "put").mockRejectedValue(new DOMException("full", "QuotaExceededError"))
    await engine.sync()
    expect(pull).toHaveBeenCalledTimes(2)
    expect(engine.getState().isOnline).toBe(true)
    expect((await readResetCopy(db))?.phase).toBe("waiting")
    await engine.stop()
  })

  it("購入済みのリストは、購入日と場所をリストの行で書き戻し、上書きになる履歴は送らない", async () => {
    await seed()
    await db.lists.add({
      id: uuid(30), name: "先週", status: "completed", purchasedAt: TIME, completedAt: TIME, location: "駅前の店",
      createdAt: TIME, updatedAt: TIME,
    } as never)
    await retirePersonalData(db, USER, 2, oldKey)
    await resolveResetCopy(USER, (await readResetCopyView(USER))!, "restore")
    const { received, transport } = mergeServer()
    await restoreResetCopy(db, USER, await newKey(2), false, transport)
    expect(received.flatMap((chunk) => chunk.history)).toEqual([])
    const bought = received.flatMap((chunk) => chunk.lists).find((list) => list.id === uuid(30))
    expect(bought).toMatchObject({ purchasedAt: TIME.toISOString(), location: expect.stringMatching(/^e1\.p2\./) })
  })

  it("新しい鍵が開くと、同期の最初に書き戻す", async () => {
    await copyThenRetire()
    const { engine, received } = await setup(2)
    await engine.sync()
    expect(received).toHaveLength(1)
    expect(await readResetCopy(db)).toBeNull()
    await engine.stop()
  })

  it("前の世代の e1 が積まれた変更は、端末の値から新しい鍵で作り直して送る。行がなければ送れない変更にする", async () => {
    const { device, engine, push } = await setup(2)
    await setMeta(db, "dataGeneration", 2)
    await db.items.add(item(ITEM, "豆乳"))
    await db.syncQueue.bulkAdd([op(1, {}), op(2, { entityId: uuid(30) })])
    await engine.sync()
    const sent = push.mock.calls.flatMap(([input]) => input.operations)
    expect(sent).toHaveLength(1)
    const { patch, opId } = sent[0] as { patch: Record<string, unknown>; opId: string }
    expect(opId).not.toBe(uuid(101))
    expect(String(patch.name)).toMatch(/^e1\.p2\./)
    expect(await openRecord(device.state.key!, "items", ITEM, patch, true)).toMatchObject({ name: "豆乳" })
    expect(await db.syncQueue.toArray()).toMatchObject([{ entityId: uuid(30), status: "failed" }])
    await engine.stop()
  })
})
