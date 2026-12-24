import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, waitFor } from "@testing-library/react"
import { focusManager } from "@tanstack/react-query"
import { renderWithQuery, serverError } from "@/components/features/groups/__tests__/inviteTestkit"
import { SESSION_USER_CHANGED } from "@/shared/schemas/e2ee"

/** お知らせの状態（#376）。取り直すとき・見たことにするとき・利用者が替わるとき */
const h = vi.hoisted(() => ({
  auth: {} as { user: { id: string } | null; status: string; refresh: () => Promise<void> },
  sync: { sessionExpired: false },
  isOffline: false,
  list: vi.fn(),
  markRead: vi.fn(),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => h.auth }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => h.sync }))
vi.mock("@/hooks/useConnectivity", () => ({ useConnectivity: () => ({ isOffline: h.isOffline }) }))
vi.mock("@/infrastructure/trpc/client", () => {
  const client = {
    notifications: {
      list: { query: (input: unknown) => h.list(input) },
      markRead: { mutate: (input: unknown) => h.markRead(input) },
    },
  }
  return { trpc: { useUtils: () => ({ client }) } }
})

import { NotificationsProvider, useNotifications } from "../NotificationsContext"

type Value = ReturnType<typeof useNotifications>
let value: Value = null
function Probe() {
  const current = useNotifications()
  // eslint-disable-next-line react-hooks/globals -- テストから今の値を見るため
  value = current
  return null
}
const ui = () => (
  <NotificationsProvider>
    <Probe />
  </NotificationsProvider>
)

const at = (minute: number) => new Date(Date.UTC(2026, 11, 24, 0, minute))
const notice = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  kind: "join_approved",
  groupId: "g1",
  createdAt: at(1),
  readAt: null,
  isDone: false,
  ...overrides,
})
const answer = (notices: ReturnType<typeof notice>[], unreadCount = notices.length) => ({ notices, unreadCount })
const ids = () => value?.notices?.map(({ id }) => id)
const cachedKeys = (client: ReturnType<typeof renderWithQuery>["client"]) =>
  client
    .getQueryCache()
    .getAll()
    .filter(({ state }) => state.data !== undefined)
    .map(({ queryKey }) => queryKey)

const comeBack = () =>
  act(async () => {
    focusManager.setFocused(false)
    focusManager.setFocused(true)
  })

beforeEach(() => {
  value = null
  h.auth = { user: { id: "u1" }, status: "authenticated", refresh: vi.fn(async () => {}) }
  h.sync.sessionExpired = false
  h.isOffline = false
  h.list.mockReset().mockResolvedValue(answer([notice("n1")]))
  h.markRead.mockReset().mockResolvedValue({ updated: 1 })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  focusManager.setFocused(undefined)
})

describe("取り直すとき", () => {
  // Scenario: ゲストには出ない
  it("ゲストでは API を呼ばず、何も渡さない", async () => {
    h.auth = { ...h.auth, user: null, status: "unauthenticated" }
    renderWithQuery(ui())
    await comeBack()
    expect(h.list).not.toHaveBeenCalled()
    expect(value).toBeNull()
  })

  it.each([
    ["オフライン", () => (h.isOffline = true)],
    ["端末に残った利用者でのオフライン", () => (h.auth = { ...h.auth, status: "offline" })],
    ["セッション切れ", () => (h.sync.sessionExpired = true)],
  ])("%s では尋ねず、読めていないと渡す", async (_label, arrange) => {
    arrange()
    renderWithQuery(ui())
    await act(async () => {})
    expect(h.list).not.toHaveBeenCalled()
    expect(value).toMatchObject({ notices: undefined, unreadCount: 0, canAsk: false, isFailed: false })
  })

  it("起動で 1 回読み、画面に戻ったときは、前から 30 秒以上たっていれば取り直す", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    renderWithQuery(ui())
    await waitFor(() => expect(ids()).toEqual(["n1"]))
    await act(async () => vi.advanceTimersByTime(29_000))
    await comeBack()
    expect(h.list).toHaveBeenCalledTimes(1)

    await act(async () => vi.advanceTimersByTime(120_000))
    expect(h.list).toHaveBeenCalledTimes(1)
    h.list.mockResolvedValue(answer([notice("n2")]))
    await comeBack()
    await waitFor(() => expect(ids()).toEqual(["n2"]))
    expect(h.list).toHaveBeenCalledTimes(2)
  })

  it("読んだ後にオフラインになっても、メモリの分は残す", async () => {
    const view = renderWithQuery(ui())
    await waitFor(() => expect(ids()).toEqual(["n1"]))
    h.isOffline = true
    h.auth = { ...h.auth, status: "offline" }
    view.rerender(ui())
    expect(ids()).toEqual(["n1"])
    expect(value?.canAsk).toBe(false)
  })

  it("読めなければ失敗と渡し、読み直せる", async () => {
    h.list.mockRejectedValueOnce(new Error("Failed to fetch"))
    renderWithQuery(ui())
    await waitFor(() => expect(value?.isFailed).toBe(true))
    await act(async () => void (await value?.refetch()))
    await waitFor(() => expect(value).toMatchObject({ isFailed: false, unreadCount: 1 }))
  })

  it("新しいサーバーが足した知らない種類は、一覧にも件数にも入れない", async () => {
    h.list.mockResolvedValue(answer([notice("n1"), notice("n2", { kind: "future_kind" })]))
    renderWithQuery(ui())
    await waitFor(() => expect(ids()).toEqual(["n1"]))
    expect(value?.unreadCount).toBe(1)
  })
})

describe("見たことにする", () => {
  it("すぐに件数から引き、一覧で受け取った日時と、画面の利用者を送る", async () => {
    let finish: (result: unknown) => void = () => {}
    h.markRead.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
    h.list.mockResolvedValue(answer([notice("n1"), notice("n2")]))
    renderWithQuery(ui())
    await waitFor(() => expect(value?.unreadCount).toBe(2))
    act(() => void value!.markRead([value!.notices![0]]))
    expect(value?.unreadCount).toBe(1)
    expect(value?.notices?.map(({ isRead }) => isRead)).toEqual([true, false])
    expect(h.markRead).toHaveBeenCalledWith({ notices: [{ id: "n1", createdAt: at(1) }], expectedUserId: "u1" })
    await act(async () => finish({ updated: 1 }))
    expect(value?.unreadCount).toBe(1)
  })

  it("何も渡さなければ送らない", async () => {
    renderWithQuery(ui())
    await waitFor(() => expect(value?.unreadCount).toBe(1))
    expect(await value!.markRead([])).toBe(true)
    expect(h.markRead).not.toHaveBeenCalled()
  })

  it("対応が済んだものを見ても、件数を二重に引かない", async () => {
    h.list.mockResolvedValue(answer([notice("n1", { isDone: true }), notice("n2")], 1))
    renderWithQuery(ui())
    await waitFor(() => expect(value?.unreadCount).toBe(1))
    await act(async () => void (await value!.markRead([value!.notices![0]])))
    expect(value?.unreadCount).toBe(1)
  })

  it("失敗したら、見ていない状態に戻す", async () => {
    h.markRead.mockRejectedValue(new Error("Failed to fetch"))
    renderWithQuery(ui())
    await waitFor(() => expect(value?.unreadCount).toBe(1))
    let result: boolean | undefined
    await act(async () => void (result = await value!.markRead(value!.notices!)))
    expect(result).toBe(false)
    expect(value?.unreadCount).toBe(1)
    expect(value?.notices?.[0].isRead).toBe(false)
  })

  it("見る前に始まった読み直しの答えで、見ていない状態に戻さない", async () => {
    renderWithQuery(ui())
    await waitFor(() => expect(value?.unreadCount).toBe(1))
    await act(async () => void (await value!.markRead(value!.notices!)))
    h.list.mockResolvedValue(answer([notice("n1"), notice("n2", { readAt: at(2) })], 1))
    await act(async () => void (await value!.refetch()))
    await waitFor(() => expect(ids()).toEqual(["n1", "n2"]))
    expect(value?.unreadCount).toBe(0)
  })

  it("見た後に日時が新しくなったお知らせは、まだ見ていないものとして出す", async () => {
    renderWithQuery(ui())
    await waitFor(() => expect(value?.unreadCount).toBe(1))
    await act(async () => void (await value!.markRead(value!.notices!)))
    h.list.mockResolvedValue(answer([notice("n1", { createdAt: at(5) })]))
    await act(async () => void (await value!.refetch()))
    await waitFor(() => expect(value?.unreadCount).toBe(1))
    expect(value?.notices?.[0].isRead).toBe(false)
  })

  it("別のタブで利用者が替わっていたら、画面の利用者を読み直す", async () => {
    h.markRead.mockRejectedValue(serverError(SESSION_USER_CHANGED, "UNAUTHORIZED"))
    renderWithQuery(ui())
    await waitFor(() => expect(value?.unreadCount).toBe(1))
    await act(async () => void (await value!.markRead(value!.notices!)))
    expect(h.auth.refresh).toHaveBeenCalled()
  })
})

describe("利用者が替わる", () => {
  // Scenario: 別のタブで利用者が替わっても、前の人の画面に出ない
  it("画面の利用者を渡して読み、サーバーが違うと断ったら、何も出さずに画面の利用者を読み直す", async () => {
    h.list.mockRejectedValue(serverError(SESSION_USER_CHANGED, "UNAUTHORIZED"))
    renderWithQuery(ui())
    await waitFor(() => expect(h.auth.refresh).toHaveBeenCalled())
    expect(h.list).toHaveBeenCalledWith({ expectedUserId: "u1" })
    expect(value?.notices).toBeUndefined()
  })

  it("前の人のお知らせを、すぐに画面から消し、メモリのキャッシュにも残さない", async () => {
    const view = renderWithQuery(ui())
    await waitFor(() => expect(ids()).toEqual(["n1"]))
    let answerSecond: (result: unknown) => void = () => {}
    h.list.mockImplementation(() => new Promise((resolve) => (answerSecond = resolve)))
    h.auth = { ...h.auth, user: { id: "u2" } }
    view.rerender(ui())
    expect(value?.notices).toBeUndefined()
    expect(value?.unreadCount).toBe(0)
    expect(cachedKeys(view.client)).toEqual([])
    await act(async () => answerSecond(answer([notice("n9")])))
    await waitFor(() => expect(ids()).toEqual(["n9"]))
    expect(cachedKeys(view.client)).toEqual([["notifications", "u2"]])
  })

  it("ログアウトしたら、画面にもメモリにも残さない", async () => {
    const view = renderWithQuery(ui())
    await waitFor(() => expect(ids()).toEqual(["n1"]))
    h.auth = { ...h.auth, user: null, status: "unauthenticated" }
    view.rerender(ui())
    expect(value).toBeNull()
    expect(cachedKeys(view.client)).toEqual([])
  })

  it("前の人の読み込みと「見た」が後から終わっても、メモリに戻らず、次の人の件数も変わらない", async () => {
    const view = renderWithQuery(ui())
    await waitFor(() => expect(ids()).toEqual(["n1"]))
    let finishList: (result: unknown) => void = () => {}
    let failMark: (error: Error) => void = () => {}
    h.list.mockImplementationOnce(() => new Promise((resolve) => (finishList = resolve)))
    h.markRead.mockImplementation(() => new Promise((_, reject) => (failMark = reject)))
    act(() => {
      void value!.refetch()
      void value!.markRead(value!.notices!)
    })
    // 次の人にも、たまたま同じ ID と日時のものがある
    h.auth = { ...h.auth, user: { id: "u2" } }
    view.rerender(ui())
    await waitFor(() => expect(value?.unreadCount).toBe(1))
    await act(async () => {
      finishList(answer([notice("late")]))
      failMark(new Error("Failed to fetch"))
    })
    expect(ids()).toEqual(["n1"])
    expect(value?.unreadCount).toBe(1)
    expect(cachedKeys(view.client)).toEqual([["notifications", "u2"]])
  })
})

it("Provider の外では null", () => {
  render(<Probe />)
  expect(value).toBeNull()
})
