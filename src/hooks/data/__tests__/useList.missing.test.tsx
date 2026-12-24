import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createClock } from "@/infrastructure/local/clock"
import { ShoppingMemosDB, db as guestDb } from "@/lib/db"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { newValueKey } from "@/test/valueKey"

/** 端末にないリストの詳細（#388）。「見つかりません」は、ないと確かめたときだけ出し、確かめる途中では出さない */
const state = vi.hoisted(() => ({
  user: null as null | { id: string },
  isAuthLoading: false,
  isMergeCompleted: false,
  engine: null as null | { getClock: () => unknown },
  sealingKey: undefined as undefined | (() => unknown),
  lastSyncAt: null as Date | null,
  userDb: null as unknown,
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user, isLoading: state.isAuthLoading }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({
    engine: state.engine,
    sealingKey: state.sealingKey,
    requestSync: () => {},
    lastSyncAt: state.lastSyncAt,
  }),
}))
vi.mock("@/lib/db/provider", () => ({ useDB: () => ({ isReady: true }) }))
vi.mock("@/lib/db/userDb", () => ({ getUserDb: () => state.userDb }))

import { useList } from "../useLists"

const USER = { id: "11111111-1111-4111-8111-111111111111" }
let userDb: ShoppingMemosDB

const listRow = (id: string) => ({ id, name: `リスト ${id}`, status: "in_progress" as const, createdAt: new Date(1) })

function loginLocalFirst() {
  state.user = USER
  state.isMergeCompleted = true
  state.engine = { getClock: () => createClock(0) }
  state.lastSyncAt = new Date()
}

/** 詳細を描画し、「見つかりません」と出る描画が一度でもあったかを覚える。other は、読み終えたことの目印にする、あるリスト */
function renderMissing(id = "gone") {
  const seen = { missing: false }
  const view = renderHook(
    ({ listId }) => {
      const detail = useList({ listId })
      const other = useList({ listId: "here" })
      if (!detail.isLoading && detail.list === null) seen.missing = true
      return { detail, other }
    },
    { initialProps: { listId: id } }
  )
  return { ...view, seen }
}

beforeEach(async () => {
  state.user = null
  state.isAuthLoading = false
  state.isMergeCompleted = false
  state.engine = null
  state.sealingKey = undefined
  state.lastSyncAt = null
  userDb = new ShoppingMemosDB(`missing-list-${crypto.randomUUID()}`)
  state.userDb = userDb
  await guestDb.lists.clear()
  await guestDb.lists.add(listRow("here"))
  await userDb.lists.add(listRow("here"))
})
afterEach(async () => {
  act(() => keyVault.clear())
  await userDb.delete()
})

describe("端末にないリストの詳細", () => {
  it.each([
    ["ゲスト", () => {}],
    ["ログイン中", loginLocalFirst],
  ])("%sで、ないリストは読み込み中のままにせず、ないと返す", async (_, setUp) => {
    setUp()
    const { result } = renderMissing()
    await waitFor(() => expect(result.current.detail.isLoading).toBe(false))
    expect(result.current.detail).toMatchObject({ list: null, items: [] })
  })

  it("ないと返した後でも、同期で行が届いたら出す", async () => {
    loginLocalFirst()
    const { result } = renderMissing()
    await waitFor(() => expect(result.current.detail.isLoading).toBe(false))
    await act(async () => void (await userDb.lists.add(listRow("gone"))))
    await waitFor(() => expect(result.current.detail.list?.name).toBe("リスト gone"))
  })

  it("開いている間に消えたら、ないと返す", async () => {
    loginLocalFirst()
    const { result } = renderMissing("here")
    await waitFor(() => expect(result.current.detail.list?.id).toBe("here"))
    await act(async () => void (await userDb.lists.delete("here")))
    await waitFor(() => expect(result.current.detail).toMatchObject({ list: null, isLoading: false }))
  })

  it("最初の同期が終わるまでは、ないと決めない", async () => {
    loginLocalFirst()
    state.lastSyncAt = null
    const { result, rerender, seen } = renderMissing()
    await waitFor(() => expect(result.current.other.list).not.toBeNull())
    expect(seen.missing).toBe(false)
    state.lastSyncAt = new Date()
    rerender({ listId: "gone" })
    await waitFor(() => expect(seen.missing).toBe(true))
  })

  it("ログインを確かめて取り込みが終わるまでは、ゲストの DB になくても、ないと決めない", async () => {
    state.isAuthLoading = true
    const { result, rerender, seen } = renderMissing()
    await waitFor(() => expect(result.current.other.list).not.toBeNull())
    // ログイン中と分かったが、取り込みはまだ
    state.isAuthLoading = false
    state.user = USER
    rerender({ listId: "gone" })
    expect(result.current.other.isLoading).toBe(false)
    expect(seen.missing).toBe(false)
    // 取り込みが終わり、ユーザー DB にはある
    await userDb.lists.add(listRow("gone"))
    loginLocalFirst()
    rerender({ listId: "gone" })
    await waitFor(() => expect(result.current.detail.list?.id).toBe("gone"))
    expect(seen.missing).toBe(false)
  })

  it("鍵が閉じている間は、ないと決めない。開いたら決める", async () => {
    loginLocalFirst()
    const key = await newValueKey()
    const sealingKey = vi.fn(() => {
      if (!keyVault.getSnapshot().open) throw new KeyClosedError()
      return key
    })
    state.sealingKey = sealingKey
    const { result, seen } = renderMissing()
    await waitFor(() => expect(result.current.other.list).not.toBeNull())
    await waitFor(() => expect(sealingKey).toHaveBeenCalled())
    expect(result.current.detail.isLoading).toBe(true)
    expect(seen.missing).toBe(false)

    act(() =>
      keyVault.setOpen(
        { userId: USER.id, generation: 1, method: "prf", dataKey: key.key, lastUsedAt: Date.now() },
        keyVault.epoch(USER.id)
      )
    )
    await waitFor(() => expect(seen.missing).toBe(true))

    // 閉じた直後の描画でも、前の答えを使わない
    act(() => keyVault.close())
    expect(result.current.detail.isLoading).toBe(true)
  })

  it("ないリストから、あるリストの URL に移っても、前の「ない」を使わない", async () => {
    loginLocalFirst()
    const { result, rerender, seen } = renderMissing()
    await waitFor(() => expect(seen.missing).toBe(true))
    seen.missing = false
    rerender({ listId: "here" })
    await waitFor(() => expect(result.current.detail.list?.id).toBe("here"))
    expect(seen.missing).toBe(false)
  })
})
