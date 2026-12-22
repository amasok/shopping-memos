// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ShoppingMemosDB, SyncQueueItem } from "@/lib/db"
import { getMeta, setMeta } from "@/lib/db/meta"
import { deleteUserDb, getUserDb } from "@/lib/db/userDb"
import { resetUserDbAfter } from "@/lib/auth/deviceCleanup"
import type { MergeInput } from "@/lib/merge/mergePayload"
import { createFakeKeys, createFakeServer } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import { createE2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { openDeviceCopy } from "@/modules/e2ee/domain/crypto"
import { newValueKey } from "@/test/valueKey"
import type { SyncPullOutput } from "@/shared/schemas/sync"
import {
  readResetCopy,
  readResetCopyView,
  requestResetWithCopy,
  resolveResetCopy,
  restoreResetCopy,
  retirePersonalData,
  retireUserData,
  saveResetCopy,
  settleResetCopy,
  UNREADABLE_LIST_NAME,
  type ResetCopyTransport,
} from "../resetCopy"
import { UNREADABLE_TEXT } from "@/modules/e2ee/domain/encryptedColumns"
import { SyncEngine } from "../SyncEngine"

/** 作り直しの端末の写し（#299 の 3.7）を、壊しにいく側から確かめる */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "22222222-2222-4222-8222-222222222222"
const TIME = new Date("2026-12-22T10:00:00.000Z")
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

let db: ShoppingMemosDB
const at = { createdAt: TIME, updatedAt: TIME }
const item = (id: string, name: string, over = {}) => ({ id, name, quantity: 1, tagIds: [] as string[], ...at, ...over })

async function seed() {
  await db.tags.add({ id: uuid(1), name: "食品", ...at })
  await db.items.bulkAdd([item(uuid(2), "牛乳"), item(uuid(5), "みんなの卵", { groupId: GROUP })])
  await setMeta(db, "dataGeneration", 1)
}
/** 画面で「書き戻す」を選ぶ */
const chooseRestore = async () => resolveResetCopy(USER, (await readResetCopyView(USER))!, "restore")
const newKey = newValueKey
/** 作り直す前の世代の鍵 */
const oldKey = await newKey(1)
const copiedIds = async () => {
  const copy = (await readResetCopy(db))!
  const rows = JSON.parse(await openDeviceCopy(copy.key, USER, copy.sealed)) as Record<string, { id: string }[]>
  return Object.values(rows)
    .flat()
    .map((row) => row.id)
    .sort()
}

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
  keyVault.clear()
  await deleteUserDb(USER)
})

describe("片づけと書き戻しが重なる（Web Locks のないブラウザ）", () => {
  it("2 つのタブが同時に片づけても、写しは 1 つで行は失われず増えない", async () => {
    await seed()
    await Promise.all([retirePersonalData(db, USER, 2, oldKey), retirePersonalData(db, USER, 2, oldKey)])
    expect(await copiedIds()).toEqual([uuid(1), uuid(2)])
    expect(await db.items.toCollection().primaryKeys()).toEqual([uuid(5)])
  })

  it("送っている間にもう一度作り直されたら、書き戻しが成功しても写しを消さず、次の世代で送り直す", async () => {
    await seed()
    await retirePersonalData(db, USER, 2, oldKey)
    await chooseRestore()
    const { transport } = mergeServer()
    transport.merge.mockImplementationOnce(async () => {
      await db.items.add(item(uuid(20), "豆腐"))
      await retirePersonalData(db, USER, 3, oldKey)
      return { mergeResult: { notImportedCount: 0 } }
    })
    await restoreResetCopy(db, USER, await newKey(2), false, transport)
    expect(await readResetCopy(db)).toMatchObject({ phase: "restore", generation: 2 })
    expect(await copiedIds()).toEqual([uuid(1), uuid(2), uuid(20)].sort())

    const next = mergeServer(3)
    await restoreResetCopy(db, USER, await newKey(3), false, next.transport)
    expect(next.received.flatMap((chunk) => chunk.items.map((row) => row.name.slice(0, 6)))).toEqual([
      "e1.p3.",
      "e1.p3.",
    ])
    expect(await readResetCopy(db)).toBeNull()
  })

  it("片づけの暗号化の間に取り消しで写しが消されても、行は写し直してから消す", async () => {
    await seed()
    await saveResetCopy(db, USER, oldKey)
    await settleResetCopy(db, { getKeySet: async () => ({ generation: 1, resetExecuteAfter: TIME }) })
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args) => {
      await settleResetCopy(db, { getKeySet: async () => ({ generation: 1, resetExecuteAfter: null }) })
      return encrypt(...args)
    })
    await retirePersonalData(db, USER, 2, oldKey)
    expect(await copiedIds()).toEqual([uuid(1), uuid(2)])
    // 取り消された写しを「書き戻し」として生き返らせない。聞き直す
    expect((await readResetCopy(db))?.phase).toBe("ask")
  })

  it("申し込みを送っている間に、ほかのタブが申し込みのない答えで片づけても、写しは消えない", async () => {
    await seed()
    const none = { getKeySet: async () => ({ generation: 1, resetExecuteAfter: null }) }
    let during: string | undefined
    await requestResetWithCopy(
      USER,
      {
        key: oldKey,
        withoutCopy: false,
        isRefused: () => false,
        request: async () => {
          during = (await settleResetCopy(db, none))?.phase
        },
      },
      { getKeySet: async () => ({ generation: 1, resetExecuteAfter: TIME }) }
    )
    expect(during).toBe("preparing")
    expect((await readResetCopy(db))?.phase).toBe("waiting")
  })

  it("申し込みが届かないまま残った準備中の写しは、しばらくたてば片づける", async () => {
    await seed()
    await saveResetCopy(db, USER, oldKey)
    const now = Date.now()
    vi.spyOn(Date, "now").mockReturnValue(now + 11 * 60 * 1000)
    await settleResetCopy(db, { getKeySet: async () => ({ generation: 1, resetExecuteAfter: null }) })
    expect(await readResetCopy(db)).toBeNull()
  })
})

describe("読めない値", () => {
  it("名前の読めないリストは、「読めない値」の文字を送らず、仮の名前で中の商品と一緒に書き戻す", async () => {
    await seed()
    await db.lists.add({ id: uuid(3), name: UNREADABLE_TEXT, status: "in_progress", ...at } as never)
    await db.listItems.add({ id: uuid(4), listId: uuid(3), name: "パン", quantity: 1, tagIds: [], checked: false, ...at } as never)
    await retirePersonalData(db, USER, 2, oldKey)
    const copy = (await readResetCopy(db))!
    const rows = JSON.parse(await openDeviceCopy(copy.key, USER, copy.sealed))
    expect(rows.lists).toMatchObject([{ id: uuid(3), name: UNREADABLE_LIST_NAME }])
    expect(rows.listItems).toMatchObject([{ id: uuid(4), name: "パン" }])
    expect(JSON.stringify(rows)).not.toContain(UNREADABLE_TEXT)
  })
})

describe("途中で落ちる", () => {
  it("片づけの最後で失敗したら、行・未送信の変更・前の鍵をすべて残し、やり直せる", async () => {
    await seed()
    await db.syncQueue.add({
      id: uuid(100), seq: 1, entity: "item", entityId: uuid(2), type: "update", patch: { name: "豆乳" },
      clientTime: TIME.toISOString(), status: "pending", retryCount: 0,
    } as SyncQueueItem)
    await db.keyStore.put({ id: "key", generation: 1, method: "prf", dataKey: (await newKey(1)).key, lastUsedAt: 0 })
    const fail = vi.spyOn(db.meta, "bulkPut").mockRejectedValueOnce(new DOMException("closed", "AbortError"))
    await expect(retirePersonalData(db, USER, 2, oldKey)).rejects.toThrow()
    fail.mockRestore()
    expect(await db.items.count()).toBe(2)
    expect(await db.tags.count()).toBe(1)
    expect(await db.syncQueue.count()).toBe(1)
    expect(await db.keyStore.get("key")).toBeDefined()
    expect(await getMeta(db, "dataGeneration")).toBe(1)

    await retirePersonalData(db, USER, 2, oldKey)
    expect(await copiedIds()).toEqual([uuid(1), uuid(2)])
    expect(await db.syncQueue.count()).toBe(0)
  })

  it("サーバーでは実行されたのに応答も確かめも届かなければ、行と写しが残り、次に気づいたときに書き戻しに進む", async () => {
    await seed()
    keyVault.setOpen(
      { userId: USER, generation: 1, method: "prf", dataKey: (await newKey(1)).key, lastUsedAt: Date.now() },
      keyVault.epoch(USER)
    )
    await expect(
      resetUserDbAfter(USER, async () => Promise.reject(new TypeError("Failed to fetch")), { locks: null })
    ).rejects.toThrow("Failed to fetch")
    expect(await db.items.count()).toBe(2)
    expect(await copiedIds()).toEqual([uuid(1), uuid(2)])

    // 次の起動では鍵が閉じていて、行は読めないものとして消える。写しから書き戻す
    keyVault.clear()
    await retireUserData(USER, 2, null)
    expect(await readResetCopy(db)).toMatchObject({ phase: "restore" })
    expect(await copiedIds()).toEqual([uuid(1), uuid(2)])
  })

  it("分けて送る書き戻しが途中で 5xx になったら写しを残し、次は同じ ID を最初から全部送る", async () => {
    const ids = Array.from({ length: 2_500 }, (_, i) => uuid(1_000 + i))
    await db.items.bulkAdd(ids.map((id) => item(id, "米")))
    await setMeta(db, "dataGeneration", 1)
    await retirePersonalData(db, USER, 2, oldKey)
    await chooseRestore()
    const { received, transport } = mergeServer()
    const key = await newKey(2)
    const accept = transport.merge.getMockImplementation()!
    transport.merge.mockImplementationOnce(accept).mockRejectedValueOnce(new Error("503"))
    await expect(restoreResetCopy(db, USER, key, false, transport)).rejects.toThrow("503")
    expect(await readResetCopy(db)).toMatchObject({ phase: "restore", rowCount: 2_500 })

    received.length = 0
    await restoreResetCopy(db, USER, key, false, transport)
    expect(received.length).toBeGreaterThan(1)
    expect(received.flatMap((chunk) => chunk.items.map((row) => row.id)).sort()).toEqual([...ids].sort())
    expect(await readResetCopy(db)).toBeNull()
  })

  it("書き戻しが届いた後の、写しを消すところで失敗したら、写しを残してやり直せる", async () => {
    await seed()
    await retirePersonalData(db, USER, 2, oldKey)
    await chooseRestore()
    const { transport } = mergeServer()
    const key = await newKey(2)
    const fail = vi.spyOn(db.meta, "put").mockRejectedValueOnce(new DOMException("closed", "AbortError"))
    await expect(restoreResetCopy(db, USER, key, false, transport)).rejects.toThrow()
    fail.mockRestore()
    expect(await copiedIds()).toEqual([uuid(1), uuid(2)])
    await restoreResetCopy(db, USER, key, false, transport)
    expect(await readResetCopy(db)).toBeNull()
  })
})

describe("続けて 2 回作り直す", () => {
  it("待っていた端末が世代 1 から 3 に飛んでも、写しを世代 3 の鍵で書き戻し、前の世代の値は送らない", async () => {
    await seed()
    await saveResetCopy(db, USER, oldKey)
    await settleResetCopy(db, { getKeySet: async () => ({ generation: 1, resetExecuteAfter: TIME }) })
    // 世代が違うサーバーの答えでは、写しを消さない
    await settleResetCopy(db, { getKeySet: async () => ({ generation: 3, resetExecuteAfter: null }) })
    await retirePersonalData(db, USER, 3, null)
    expect(await readResetCopy(db)).toMatchObject({ phase: "restore", generation: 2 })

    const { received, transport } = mergeServer(3)
    await restoreResetCopy(db, USER, await newKey(2), false, transport)
    expect(transport.merge).not.toHaveBeenCalled()
    await restoreResetCopy(db, USER, await newKey(3), false, transport)
    expect(received.flatMap((chunk) => chunk.items.map((row) => row.name.slice(0, 6)))).toEqual(["e1.p3."])
    expect(JSON.stringify(received)).not.toMatch(/e1\.p[12]\./)
  })
})

describe("pull で作り直しに気づく", () => {
  it("pull の応答の世代が違えば、サーバーの行もカーソルも入れず、グループの行を残して書き戻すかを聞く", async () => {
    await seed()
    const server = createFakeServer()
    const device = await createFakeKeys(1)
    const session = createE2eeSession({
      userId: USER,
      api: server.api,
      keys: device.keys,
      retire: (generation, key) => retirePersonalData(db, USER, generation, key),
    })
    let generation = 1
    const pull = vi.fn(
      async () =>
        ({
          changes: {
            tags: [],
            items: generation === 1 ? [] : [item(uuid(30), "新しい世代の行")],
            lists: [],
            listItems: [],
          },
          nextCursor: `c${generation}`,
          hasMore: false,
          serverTime: TIME.toISOString(),
          e2eeGeneration: generation,
          memberships: { groupIds: [GROUP] },
        }) as unknown as SyncPullOutput
    )
    const engine = new SyncEngine({
      db,
      transport: { push: vi.fn(), pull },
      e2ee: session,
      lockName: "x",
      locks: null,
      setTimer: () => 0,
      clearTimer: () => {},
    })
    await engine.sync()
    expect(await db.items.count()).toBe(2)

    generation = 2
    server.state.keySet = { ...server.state.keySet!, generation: 2, ready: false }
    await engine.sync()
    expect(device.state.key).toBeNull()
    expect(await db.items.toCollection().primaryKeys()).toEqual([uuid(5)])
    expect(await getMeta(db, "cursor")).toBeUndefined()
    expect(await readResetCopy(db)).toMatchObject({ phase: "ask" })
    expect(await copiedIds()).toEqual([uuid(1), uuid(2)])
    await engine.stop()
  })
})
