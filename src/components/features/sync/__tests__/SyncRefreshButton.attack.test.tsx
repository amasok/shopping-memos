import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { ShoppingMemosDB } from "@/lib/db"
import type { SyncPullInput, SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { SyncEngine } from "@/infrastructure/sync/SyncEngine"
import { flushPromises } from "@/test/settle"

const state = vi.hoisted(() => ({ isOffline: false, isLocalMode: true, engine: null as unknown, sync: null as unknown }))

vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({
    isSyncing: false,
    engine: state.engine,
    sync: () => (state.sync as () => Promise<void>)(),
  }),
}))
vi.mock("@/hooks/useConnectivity", () => ({
  useConnectivity: () => ({ isOffline: state.isOffline, isLocalMode: state.isLocalMode }),
}))

import { ToastProvider } from "@/contexts/ToastContext"
import { REFRESHED_TOAST_TEXT, SyncRefreshButton } from "../SyncRefreshButton"

const SERVER_TIME = "2026-12-01T00:00:00.000Z"
const page = (): SyncPullOutput => ({
  serverTime: SERVER_TIME,
  changes: { tags: [], items: [], lists: [], listItems: [] },
  memberships: { groupIds: [] },
  nextCursor: "c1",
  hasMore: false,
})

let db: ShoppingMemosDB
let instance: SyncEngine
let push: ReturnType<typeof vi.fn<(input: SyncPushInput) => Promise<SyncPushOutput>>>
let pull: ReturnType<typeof vi.fn<(input: SyncPullInput) => Promise<SyncPullOutput>>>

const button = () => screen.getByRole("button", { name: "最新の状態にする" })
const renderButton = () => render(<ToastProvider><SyncRefreshButton /></ToastProvider>)

beforeEach(() => {
  state.isOffline = false
  state.isLocalMode = true
  db = new ShoppingMemosDB(`refresh-attack-${crypto.randomUUID()}`)
  push = vi.fn(async (input) => ({ serverTime: SERVER_TIME, results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })) }))
  pull = vi.fn(async () => page())
  instance = new SyncEngine({ db, transport: { push, pull }, e2ee: null, lockName: "refresh-attack", locks: null, setTimer: () => 0, clearTimer: () => {} })
  state.engine = instance
  state.sync = () => instance.sync()
})
afterEach(async () => {
  cleanup()
  await instance.stop()
  vi.restoreAllMocks()
  await db.delete()
})

const serverError = () => Object.assign(new Error("boom"), { data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } })

describe("手動の更新（本物の SyncEngine）", () => {
  it("押すと未送信があれば sync.push、そして sync.pull が呼ばれ、成功のトーストが 1 回出る", async () => {
    await db.syncQueue.add({ id: "00000000-0000-4000-8000-000000000001", seq: 1, entity: "tag", entityId: "00000000-0000-4000-8000-000000000101", type: "update", patch: { name: "x" }, clientTime: SERVER_TIME, retryCount: 0, status: "pending" })
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByText(REFRESHED_TOAST_TEXT)).toBeInTheDocument()
    expect(push).toHaveBeenCalledTimes(1)
    expect(pull).toHaveBeenCalledTimes(1)
    expect(screen.getAllByText(REFRESHED_TOAST_TEXT)).toHaveLength(1)
  })

  it("未送信がなければ sync.push は呼ばず、sync.pull だけ呼ぶ", async () => {
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByText(REFRESHED_TOAST_TEXT)).toBeInTheDocument()
    expect(push).not.toHaveBeenCalled()
    expect(pull).toHaveBeenCalledTimes(1)
  })

  it.each([500, 429, 503])("sync.pull が %i で失敗したら失敗のトーストだけが出て、最新の状態ですは出ない", async (httpStatus) => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    pull.mockRejectedValue(Object.assign(new Error("boom"), { data: { httpStatus } }))
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByText(/最新の状態にできませんでした/)).toBeInTheDocument()
    expect(screen.queryByText(REFRESHED_TOAST_TEXT)).toBeNull()
  })

  it("通信が届かない（オフライン相当）失敗でも、最新の状態ですは出ない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    pull.mockRejectedValue(new TypeError("Failed to fetch"))
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByText(/最新の状態にできませんでした/)).toBeInTheDocument()
    expect(screen.queryByText(REFRESHED_TOAST_TEXT)).toBeNull()
  })

  it("push が 500 で失敗したときも、成功のトーストは出ない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    await db.syncQueue.add({ id: "00000000-0000-4000-8000-000000000001", seq: 1, entity: "tag", entityId: "00000000-0000-4000-8000-000000000101", type: "update", patch: { name: "x" }, clientTime: SERVER_TIME, retryCount: 0, status: "pending" })
    push.mockRejectedValue(serverError())
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByText(/最新の状態にできませんでした/)).toBeInTheDocument()
    expect(screen.queryByText(REFRESHED_TOAST_TEXT)).toBeNull()
    expect(pull).not.toHaveBeenCalled()
  })

  it("失敗のあとにもう一度押して成功したら、成功のトーストが出る（前の失敗に引きずられない）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    pull.mockRejectedValueOnce(serverError())
    renderButton()
    fireEvent.click(button())
    await screen.findByText(/最新の状態にできませんでした/)
    fireEvent.click(button())
    expect(await screen.findByText(REFRESHED_TOAST_TEXT)).toBeInTheDocument()
  })

  it("同じ tick での二度押しでも、成功のトーストは 1 つ以下", async () => {
    let release!: () => void
    let calls = 0
    pull.mockImplementation(() => {
      calls += 1
      return calls === 1 ? new Promise<SyncPullOutput>((resolve) => (release = () => resolve(page()))) : Promise.resolve(page())
    })
    const syncs: Promise<void>[] = []
    state.sync = () => {
      const work = instance.sync()
      syncs.push(work)
      return work
    }
    renderButton()
    fireEvent.click(button())
    fireEvent.click(button())
    await waitFor(() => expect(pull).toHaveBeenCalledTimes(1))
    await act(async () => release())
    // 押した分の同期が全部終わり、その知らせが出るところまで待つ（2 つ目の押下が無視される実装でもよい）
    expect(syncs.length).toBeGreaterThan(0)
    await act(async () => {
      await Promise.all(syncs)
      await flushPromises()
    })
    expect(screen.getByText(REFRESHED_TOAST_TEXT)).toBeInTheDocument()
    // 同じ tick の二度押しは React が disabled にする前に 2 つ目が走る。エンジンの rerun で pull は 2 回になりうる（low）。
    // 画面に出す成功の知らせは 1 つにとどめる
    expect(screen.getAllByText(REFRESHED_TOAST_TEXT).length).toBeLessThanOrEqual(1)
  })

  it("オフラインでは押しても同期しない", () => {
    state.isOffline = true
    renderButton()
    fireEvent.click(button())
    expect(pull).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it("エンジンがまだない（null）間は押せず、押しても何も起きない", () => {
    state.engine = null
    renderButton()
    expect(button()).toBeDisabled()
    fireEvent.click(button())
    expect(screen.queryByText(REFRESHED_TOAST_TEXT)).toBeNull()
  })
})
