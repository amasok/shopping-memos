import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"

/** ゲストのデータの取り込みの暗号化（#299 の 3.5） */
const USER = "11111111-1111-4111-8111-111111111111"
const state = vi.hoisted(() => ({
  data: {} as Record<string, unknown[]>,
  user: null as unknown,
  mutateAsync: vi.fn(),
  getTags: vi.fn(),
  applyMergeOutcome: vi.fn(async () => {}),
  api: { getKeySet: vi.fn(), startEncryption: vi.fn() },
}))
vi.mock("@/components/features/e2ee/useE2eeApi", () => ({ useE2eeApi: () => state.api }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user, isLoading: false }) }))
vi.mock("@/infrastructure/trpc/client", () => {
  const utils = { client: { catalog: { getTags: { query: (input: unknown) => state.getTags(input) } } } }
  return { trpc: { useUtils: () => utils, sync: { merge: { useMutation: () => ({ mutateAsync: state.mutateAsync }) } } } }
})
vi.mock("@/lib/db/guestData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/guestData")>()),
  loadGuestDataForMerge: async () => state.data,
  applyMergeOutcome: state.applyMergeOutcome,
  ensureGuestDataMigrated: async () => true,
}))

import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { openRecord, sealRecord } from "@/modules/e2ee/application/client/recordCipher"
import { generateDataKey, importAesKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { syncMergeStrictInputSchema } from "@/shared/schemas/sync"
import { DataMergeProvider, useDataMerge } from "../DataMergeContext"

const NOW = new Date("2026-03-01T09:00:00Z")
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const ITEM = uuid(1)
const TAG = uuid(2)
const LIST = uuid(3)
const LIST_ITEM = uuid(4)
const DONE_LIST = uuid(5)
const OWN_TAG = uuid(6)
const KEY_SET = { generation: 1, ready: true, encryptionStartedAt: NOW, migratedAt: NOW, wraps: [] }

function Probe() {
  const { isWaitingForKey, isMerging, error } = useDataMerge()
  return <p data-testid="probe">{`${isWaitingForKey ? "waiting" : "-"}/${isMerging ? "merging" : "-"}/${error ?? "-"}`}</p>
}
const renderProvider = () => render(<DataMergeProvider><Probe /></DataMergeProvider>)

async function newKey(): Promise<ValueKey> {
  return { version: 1, key: await importAesKey(generateDataKey()) }
}
function openVault({ key, version }: ValueKey) {
  const open = { userId: USER, generation: version, method: "prf" as const, dataKey: key, lastUsedAt: Date.now() }
  act(() => keyVault.setOpen(open, keyVault.epoch(USER)))
}
/** 送ったデータの全部のチャンクを、表ごとにまとめる */
function sent(entity: string): Array<Record<string, unknown>> {
  return state.mutateAsync.mock.calls.flatMap(([input]) => input.data[entity] ?? [])
}

beforeEach(() => {
  localStorage.clear()
  state.user = { id: USER }
  state.data = {
    tags: [{ id: TAG, name: "食品", createdAt: NOW }],
    items: [{ id: ITEM, name: "牛乳", memo: "低脂肪", quantity: 1, tagIds: [TAG], createdAt: NOW, updatedAt: NOW }],
    lists: [
      { id: LIST, name: "週末", status: "in_progress", createdAt: NOW, updatedAt: NOW },
      { id: DONE_LIST, name: "先週", status: "completed", location: "駅前の店", createdAt: NOW, updatedAt: NOW, purchasedAt: NOW },
    ],
    listItems: [
      { id: LIST_ITEM, listId: LIST, itemId: ITEM, name: "牛乳", memo: "", quantity: 1, tagIds: [TAG], checked: false, createdAt: NOW, updatedAt: NOW },
    ],
  }
  state.getTags.mockReset().mockResolvedValue([])
  state.applyMergeOutcome.mockClear()
  state.api.getKeySet.mockReset().mockResolvedValue(KEY_SET)
  state.api.startEncryption.mockReset().mockResolvedValue({})
  state.mutateAsync.mockReset().mockResolvedValue({
    mergeResult: { success: true, mergedCounts: {}, notImportedCount: 0, notImported: [], errors: [] },
  })
  Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, reload: vi.fn() } })
})
afterEach(() => {
  cleanup()
  keyVault.clear()
})

describe("ゲストのデータの取り込みの暗号化", () => {
  it("鍵が開くまでゲストのデータの取り込みを待ち、開いたら暗号化して送る", async () => {
    renderProvider()
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveTextContent("waiting/-/-"))
    expect(state.mutateAsync).not.toHaveBeenCalled()
    expect(state.applyMergeOutcome).not.toHaveBeenCalled()
    expect(localStorage.getItem(`data-merge-completed-${USER}`)).toBeNull()

    const key = await newKey()
    openVault(key)
    await waitFor(() => expect(state.applyMergeOutcome).toHaveBeenCalledTimes(1))
    const wire = JSON.stringify(state.mutateAsync.mock.calls)
    for (const plain of ["牛乳", "低脂肪", "食品", "週末", "先週", "駅前の店"]) expect(wire).not.toContain(plain)
    for (const [input] of state.mutateAsync.mock.calls) {
      expect(input.protocolVersion).toBe(4)
      expect(input.expectedUserId).toBe(USER)
      expect(syncMergeStrictInputSchema.safeParse(input).success).toBe(true)
    }
    const open = (table: E2eeTable, id: string, row: Record<string, unknown>) => openRecord(key, table, id, row, true)
    expect(await open("items", ITEM, sent("items")[0])).toMatchObject({ name: "牛乳", memo: "低脂肪" })
    expect(await open("tags", TAG, sent("tags")[0])).toMatchObject({ name: "食品" })
    expect(await open("shopping_lists", LIST, sent("lists").find((l) => l.id === LIST)!)).toMatchObject({ name: "週末" })
    expect(await open("list_items", LIST_ITEM, sent("listItems")[0])).toMatchObject({ name: "牛乳" })
    const history = sent("history")[0]
    expect(history.listId).toBe(DONE_LIST)
    expect(await open("shopping_lists", DONE_LIST, history)).toMatchObject({ location: "駅前の店" })
  })

  it("端末に残す分は平文のまま（鍵が変わっても失わないように）", async () => {
    openVault(await newKey())
    renderProvider()
    await waitFor(() => expect(state.applyMergeOutcome).toHaveBeenCalledTimes(1))
    expect(JSON.stringify(state.applyMergeOutcome.mock.calls)).not.toContain("e1.")
  })

  it("鍵のない利用者は平文で取り込む", async () => {
    state.api.getKeySet.mockResolvedValue(null)
    renderProvider()
    await waitFor(() => expect(state.applyMergeOutcome).toHaveBeenCalledTimes(1))
    expect(sent("items")[0]).toMatchObject({ name: "牛乳", memo: "低脂肪" })
    expect(state.api.startEncryption).not.toHaveBeenCalled()
  })

  it("鍵を作り直した後で、まだ準備していない利用者は、平文で送らず準備を待つ", async () => {
    state.api.getKeySet.mockResolvedValue({ ...KEY_SET, generation: 2, ready: false, encryptionStartedAt: null, migratedAt: null })
    renderProvider()
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveTextContent("waiting/-/-"))
    expect(state.mutateAsync).not.toHaveBeenCalled()
  })

  it("鍵の組を読めなければ、何も送らずに失敗にする", async () => {
    state.api.getKeySet.mockRejectedValue(new Error("Failed to fetch"))
    renderProvider()
    await waitFor(() => expect(screen.getByTestId("probe")).not.toHaveTextContent("-/-/-"))
    await waitFor(() => expect(screen.getByTestId("probe").textContent).not.toMatch(/\/-$/))
    expect(state.mutateAsync).not.toHaveBeenCalled()
    expect(state.applyMergeOutcome).not.toHaveBeenCalled()
  })

  it("自分のタグは解いてから名前で突き合わせ、解けないタグとは突き合わせない", async () => {
    const key = await newKey()
    const own = await sealRecord(key, "tags", OWN_TAG, { id: OWN_TAG, name: "食品" })
    const broken = await sealRecord(await newKey(), "tags", uuid(7), { id: uuid(7), name: "食品" })
    state.getTags.mockResolvedValue([broken, own])
    openVault(key)
    renderProvider()
    await waitFor(() => expect(state.applyMergeOutcome).toHaveBeenCalledTimes(1))
    expect(sent("tags")).toEqual([])
    expect(sent("items")[0].tagIds).toEqual([OWN_TAG])
  })
})
