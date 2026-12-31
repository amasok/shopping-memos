import "fake-indexeddb/auto"
import { renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createClock } from "@/infrastructure/local/clock"
import { ShoppingMemosDB } from "@/lib/db"
import { GroupKeyWaitingError, type GroupKeyView } from "@/modules/e2ee/application/client/groupKeyring"
import { generateGroupKey, importGroupValueKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { UNREADABLE_TEXT } from "@/modules/e2ee/domain/encryptedColumns"
import { groupValue } from "@/test/groupKeyDevice"

/** 画面に出すグループの名前と、名前の変更で送る値（#300 の 2.2） */
const GROUP = "22222222-2222-4222-8222-222222222222"
const PLAIN = "33333333-3333-4333-8333-333333333333"
const at = new Date("2026-12-23T10:00:00.000Z")

const state = vi.hoisted(() => ({
  groupKeys: undefined as unknown,
  groupKeyring: undefined as unknown,
  serverGroups: [] as unknown[],
  userDb: null as unknown,
  engine: null as unknown,
  isMergeCompleted: true,
  sync: vi.fn(async () => {}),
  invalidate: vi.fn(async () => {}),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "user-1" }, isLoading: false }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({
    engine: state.engine, requestSync: () => {}, sync: state.sync, lastSyncAt: new Date(), groupKeys: state.groupKeys,
    groupKeyring: state.groupKeyring,
  }),
}))
vi.mock("@/lib/db/provider", () => ({ useDB: () => ({ isReady: true }) }))
vi.mock("@/lib/db/userDb", () => ({ getUserDb: () => state.userDb }))
vi.mock("@/infrastructure/trpc/client", () => ({
  trpc: {
    useUtils: () => ({ identity: { getGroups: { invalidate: state.invalidate } } }),
    identity: {
      getGroups: { useQuery: () => ({ data: state.serverGroups, isLoading: false, error: null, refetch: async () => {} }) },
      getGroupMembers: { useQuery: () => ({ data: [], isLoading: false, error: null, refetch: async () => {} }) },
    },
  },
}))

import { useCatalogSource } from "../useCatalogSource"
import { useGroup, useGroups } from "../useGroups"

let db: ShoppingMemosDB
let key: GroupKey

/** 切り替え済みのグループの鍵を持つ（holds が false なら鍵待ち）端末 */
async function viewOf(holds: boolean): Promise<GroupKeyView> {
  const value = await importGroupValueKey(key)
  return {
    isReady: () => true,
    isPlain: (id: string) => id !== GROUP,
    isEncrypted: (id: string) => id === GROUP,
    isMember: () => true,
    isGone: () => false,
    isStale: () => false,
    isRotating: () => false,
    currentKeyId: (id: string) => (id === GROUP ? key.keyId : null),
    currentKey: (id: string) => (holds && id === GROUP ? value : null),
    keyOf: (id: string, keyId: string) => (holds && id === GROUP && keyId === key.keyId ? value : null),
    goneKey: () => null,
  } as unknown as GroupKeyView
}
const nameValue = () => groupValue(key, { table: "groups", column: "name", rowId: GROUP }, "家族")
const useOwnGroup = () => useGroup({ groupId: GROUP })

beforeEach(async () => {
  db = new ShoppingMemosDB(`group-names-${crypto.randomUUID()}`)
  key = generateGroupKey(GROUP, 1)
  state.userDb = db
  state.engine = { getClock: () => createClock(0) }
  state.groupKeys = undefined
  state.groupKeyring = undefined
  state.serverGroups = []
  state.isMergeCompleted = true
  state.sync.mockClear()
  state.invalidate.mockClear()
})
afterEach(async () => {
  await db.delete()
})

describe("グループの一覧の取り直し", () => {
  it("同期が例外を投げても、サーバーのグループの一覧のキャッシュを無効にする（#311）", async () => {
    const { result } = renderHook(() => useGroups())
    state.sync.mockRejectedValueOnce(new Error("boom"))
    await expect(result.current.refetch()).rejects.toThrow("boom")
    expect(state.invalidate).toHaveBeenCalledTimes(1)
  })
})

describe("グループの名前", () => {
  it.each([
    ["鍵を持つ", true, "家族"],
    ["鍵待ち", false, UNREADABLE_TEXT],
  ])("%s 端末の一覧と詳細には、暗号文を出さない", async (_, holds, shown) => {
    state.groupKeys = await viewOf(holds)
    const name = await nameValue()
    await db.groups.bulkAdd([
      { id: GROUP, name, ownerId: "user-1", createdAt: at, updatedAt: at },
      { id: PLAIN, name: "友だち", ownerId: "user-1", createdAt: new Date(at.getTime() + 1), updatedAt: at },
    ])
    state.serverGroups = [{ id: GROUP, name }, { id: PLAIN, name: "友だち" }]
    const seen: string[] = []
    const { result } = renderHook(() => {
      const list = useGroups()
      const own = useOwnGroup()
      seen.push(...list.groups.map((g) => g.name), own.group?.name ?? "")
      return { list, own }
    })
    await waitFor(() => expect(result.current.list.groups.map((g) => g.name)).toEqual([shown, "友だち"]))
    await waitFor(() => expect(result.current.own.group?.name).toBe(shown))
    expect(seen.filter((text) => text.startsWith("e1."))).toEqual([])
  })

  it("鍵を持つか、鍵待ちか、どちらでもないかを返す", async () => {
    state.serverGroups = [{ id: GROUP, name: "家族" }, { id: PLAIN, name: "友だち" }]
    const statusOf = (groupId: string) => {
      const { result, unmount } = renderHook(() => useGroup({ groupId }))
      const { keyStatus } = result.current
      unmount()
      return keyStatus
    }
    state.groupKeys = await viewOf(true)
    expect([statusOf(GROUP), statusOf(PLAIN)]).toEqual(["held", "none"])
    state.groupKeys = await viewOf(false)
    expect([statusOf(GROUP), statusOf(PLAIN)]).toEqual(["waiting", "none"])
    // 自分の鍵が閉じている間は、鍵待ちとは言わない
    state.groupKeys = { ...(await viewOf(false)), isReady: () => false }
    expect(statusOf(GROUP)).toBe("none")
  })

  it("名前が暗号文か、端末が鍵の状態を知っているグループだけを、暗号化したグループとする", async () => {
    const isEncrypted = async (groupId: string) => {
      const { result, unmount } = renderHook(() => useGroup({ groupId }))
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      const { isEncrypted: value } = result.current
      unmount()
      return value
    }
    // 端末がまだグループの状態を知らなくても、サーバーの名前が暗号文なら
    state.serverGroups = [{ id: GROUP, name: await nameValue() }, { id: PLAIN, name: "友だち" }]
    expect([await isEncrypted(GROUP), await isEncrypted(PLAIN)]).toEqual([true, false])
    // サーバーが平文の名前を返しても
    state.groupKeys = await viewOf(true)
    state.serverGroups = [{ id: GROUP, name: "家族" }, { id: PLAIN, name: "友だち" }]
    expect([await isEncrypted(GROUP), await isEncrypted(PLAIN)]).toEqual([true, false])
  })

  it("マージの前にサーバーから読む一覧にも、暗号文を出さない", async () => {
    state.isMergeCompleted = false
    state.groupKeys = await viewOf(true)
    state.serverGroups = [{ id: GROUP, name: await nameValue() }]
    const seen: string[] = []
    const { result } = renderHook(() => {
      const list = useGroups()
      seen.push(...list.groups.map((g) => g.name))
      return list
    })
    expect(result.current.isLoading).toBe(true)
    await waitFor(() => expect(result.current.groups.map((g) => g.name)).toEqual(["家族"]))
    expect(result.current.isLoading).toBe(false)
    expect(seen.filter((text) => text.startsWith("e1."))).toEqual([])
  })

  it("暗号化したグループがなければ、詳細は待たずにそのまま出す", () => {
    state.serverGroups = [{ id: GROUP, name: "家族" }]
    const { result } = renderHook(useOwnGroup)
    expect(result.current).toMatchObject({ isLoading: false, group: { name: "家族" } })
  })
})

describe("名前の変更で送る値", () => {
  it("暗号化したグループは今の鍵の e1.g、平文のグループはそのまま", async () => {
    state.groupKeys = await viewOf(true)
    state.serverGroups = [{ id: GROUP, name: await nameValue() }]
    const own = renderHook(useOwnGroup)
    await waitFor(() => expect(own.result.current.isLoading).toBe(false))
    expect(await own.result.current.sealName("実家")).toMatch(new RegExp(`^e1\\.g${key.keyId}\\.`))
    state.serverGroups = [{ id: PLAIN, name: "友だち" }]
    const plain = renderHook(() => useGroup({ groupId: PLAIN }))
    expect(await plain.result.current.sealName("仲間")).toBe("仲間")
  })

  it("鍵待ち・切り替えを端末がまだ知らない・読めない名前のときは、平文を送らずに断る", async () => {
    state.serverGroups = [{ id: GROUP, name: await nameValue() }]
    for (const view of [await viewOf(false), undefined, null]) {
      state.groupKeys = view
      const { result, unmount } = renderHook(useOwnGroup)
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      await expect(result.current.sealName("実家")).rejects.toThrow(GroupKeyWaitingError)
      unmount()
    }
    state.groupKeys = await viewOf(true)
    const { result, unmount } = renderHook(useOwnGroup)
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    await expect(result.current.sealName(UNREADABLE_TEXT)).rejects.toThrow(GroupKeyWaitingError)
    unmount()
    // 端末の写しを読み終えるまでは、サーバーが平文の名前を返しても、平文のグループとは決めない
    state.groupKeys = null
    state.serverGroups = [{ id: GROUP, name: "家族" }]
    const loading = renderHook(useOwnGroup)
    await expect(loading.result.current.sealName("実家")).rejects.toThrow(GroupKeyWaitingError)
  })
})

describe("同期の直後の名前の変更", () => {
  it("描画を待たずに、鍵束が受け取ったばかりの鍵で包む", async () => {
    state.groupKeys = await viewOf(false)
    state.serverGroups = [{ id: GROUP, name: await nameValue() }]
    const fresh = await viewOf(true)
    state.groupKeyring = { getView: () => fresh }
    const { result } = renderHook(useOwnGroup)
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(await result.current.sealName("実家")).toMatch(new RegExp(`^e1\\.g${key.keyId}\\.`))
  })
})

describe("カタログの読み書き先", () => {
  it("グループの鍵の写しを読み終えるまでは、端末の DB を渡さない（平文で書かせない）", async () => {
    state.groupKeys = null
    const { result, rerender } = renderHook(useCatalogSource)
    expect(result.current.store).toBeNull()
    const view = await viewOf(true)
    state.groupKeys = view
    rerender()
    expect(result.current.store?.groupKeys?.()).toBe(view)
  })
})
