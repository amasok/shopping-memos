import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NOTICES_CHANGED_MESSAGE, OPEN_NOTICES_MESSAGE } from "@/lib/sw/pushMessages"
import { FakePushBrowser, fakePublicKey } from "@/test/fakePush"

/** 設定の「通知」・ホームの案内・Service Worker からの合図（#376 の 3.4・3.6） */
const h = vi.hoisted(() => ({
  auth: {} as { user: { id: string } | null; sessionCreatedAt: Date | null },
  notifications: null as {
    canAsk: boolean
    refetch: () => Promise<unknown>
    notices?: unknown[]
    unreadCount?: number
    checkedAt?: number
  } | null,
  isOffline: false,
  showError: vi.fn(),
  router: { push: vi.fn() },
  api: { config: vi.fn(), register: vi.fn(), release: vi.fn() },
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => h.auth }))
vi.mock("@/contexts/NotificationsContext", () => ({ useNotifications: () => h.notifications }))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: h.showError }) }))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: h.isOffline, hint: h.isOffline ? "オンラインのときに使えます" : null }),
}))
vi.mock("next/navigation", () => ({ useRouter: () => h.router }))
vi.mock("@/lib/push/pushApi", () => ({ pushApi: h.api }))

import { PushGuide } from "@/components/features/notifications/PushGuide"
import { NotificationSection } from "@/components/features/settings/NotificationSection"
import { PUSH_OWNER_KEY } from "@/lib/push/pushSubscription"
import { PushProvider } from "../PushContext"

const KEY = fakePublicKey(1)
const refetch = vi.fn(async () => {})
let browser: FakePushBrowser

const settings = () => (
  <PushProvider>
    <NotificationSection />
  </PushProvider>
)
const home = () => (
  <PushProvider>
    <PushGuide />
  </PushProvider>
)
const section = () => screen.findByTestId("notification-section")
const button = (name: string) => screen.findByRole("button", { name })
/** 端末を調べ終えるまで待つ。何も出ないことを確かめる前に使う */
const inspected = async () => {
  await waitFor(() => expect(h.api.config).toHaveBeenCalled())
  await act(async () => {})
}

beforeEach(() => {
  localStorage.clear()
  browser = new FakePushBrowser()
  browser.permission = "default"
  browser.install()
  h.auth = { user: { id: "u1" }, sessionCreatedAt: new Date(1000) }
  h.notifications = { canAsk: true, refetch }
  h.isOffline = false
  refetch.mockClear()
  h.showError.mockReset()
  h.router.push.mockReset()
  h.api.config.mockReset().mockResolvedValue({ publicKey: KEY })
  h.api.register.mockReset().mockResolvedValue({ success: true })
  h.api.release.mockReset().mockResolvedValue({ success: true })
})
afterEach(() => {
  cleanup()
  browser.uninstall()
  vi.restoreAllMocks()
})

describe("設定の「通知」", () => {
  // Scenario: オンにすると登録される / 開いただけでは許可を求めない
  it("開いただけでは許可を求めず、オンにすると登録されて「この端末に届きます」と出る", async () => {
    render(settings())
    const enable = await button("オンにする")
    expect(await section()).toHaveTextContent("アプリを閉じていても、この端末にお知らせを届けます。")
    expect(browser.subscribe).not.toHaveBeenCalled()
    expect(Notification.requestPermission).not.toHaveBeenCalled()
    fireEvent.click(enable)
    // 押した処理の中で購読している
    expect(browser.subscribe).toHaveBeenCalledTimes(1)
    await button("オフにする")
    expect(await section()).toHaveTextContent("この端末に届きます。30 日アプリを開かないと止まります。")
    expect(h.api.register).toHaveBeenCalledWith(expect.objectContaining({ expectedUserId: "u1" }))
  })

  // Scenario: オフにするとその端末だけに届かなくなる
  it("オフにすると、登録を消して「オンにする」に戻る", async () => {
    localStorage.setItem(PUSH_OWNER_KEY, "u1")
    const { endpoint } = browser.seed(KEY)
    render(settings())
    fireEvent.click(await button("オフにする"))
    await button("オンにする")
    expect(h.api.release).toHaveBeenCalledWith(endpoint)
  })

  // Scenario: 登録に失敗したらオフに戻る
  it("登録に失敗したら、購読を解き、オンにできなかったと出る", async () => {
    h.api.register.mockRejectedValue(new Error("x"))
    render(settings())
    fireEvent.click(await button("オンにする"))
    expect(await screen.findByRole("alert")).toHaveTextContent("オンにできませんでした。もう一度お試しください")
    expect(browser.subscription).toBeNull()
    expect(await button("オンにする")).toBeEnabled()
  })

  // Scenario: 断った端末には戻し方が出る
  it.each([
    ["前から断っている", "denied" as const, false],
    ["今の許可の画面で断った", "default" as const, true],
  ])("%s ときは、ボタンの代わりにブラウザの設定で許可する案内が出る", async (_name, permission, isAsked) => {
    browser.permission = permission
    browser.answer = "denied"
    render(settings())
    if (isAsked) fireEvent.click(await button("オンにする"))
    await waitFor(async () => expect(await section()).toHaveTextContent("ブラウザの設定で、通知が止められています"))
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  // Scenario: iPhone のブラウザではホーム画面への追加を案内する
  it("iPhone のブラウザでは、ホーム画面に追加したアプリから開く案内が出る", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")
    render(settings())
    expect(await section()).toHaveTextContent("ホーム画面に追加したアプリから開くと、使えます。")
    expect(screen.queryByRole("button")).toBeNull()
  })

  // Scenario: 古い Service Worker ではオンにさせない
  it("前の版の Service Worker が答えなければ、更新の案内だけが出る", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true, advanceTimeDelta: 500 })
    try {
      browser.isSupportedWorker = false
      render(settings())
      await inspected()
      await act(() => vi.advanceTimersByTimeAsync(3_000))
      expect(await section()).toHaveTextContent("アプリを更新すると使えます。")
      expect(screen.queryByRole("button")).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("購読し直せなければ「通知が止まっています」と、もう一度オンにするボタンが出る", async () => {
    localStorage.setItem(PUSH_OWNER_KEY, "u1")
    render(settings())
    fireEvent.click(await button("もう一度オンにする"))
    await button("オフにする")
  })

  it("オフラインでは押せず、理由を添える", async () => {
    const view = render(settings())
    await section()
    h.isOffline = true
    view.rerender(settings())
    expect(await button("オンにする")).toBeDisabled()
    expect(await section()).toHaveTextContent("オンラインのときに使えます")
  })

  // Scenario: 鍵がなければお知らせだけが動く
  it("サーバーに鍵がなければ、節を出さない", async () => {
    h.api.config.mockResolvedValue({ publicKey: null })
    render(settings())
    await inspected()
    expect(screen.queryByTestId("notification-section")).toBeNull()
  })

  it("セッションが入れ替わると登録し直し、別の人に替わると前の人の登録を消して「オフ」と出る", async () => {
    localStorage.setItem(PUSH_OWNER_KEY, "u1")
    const { endpoint } = browser.seed(KEY)
    browser.permission = "granted"
    const view = render(settings())
    await button("オフにする")
    expect(h.api.register).toHaveBeenCalledTimes(1)
    h.auth = { ...h.auth, sessionCreatedAt: new Date(2000) }
    view.rerender(settings())
    await waitFor(() => expect(h.api.register).toHaveBeenCalledTimes(2))

    h.auth = { user: { id: "u2" }, sessionCreatedAt: new Date(3000) }
    view.rerender(settings())
    // 調べ終えるまで、前の人の状態を出さない
    expect(screen.queryByTestId("notification-section")).toBeNull()
    await button("オンにする")
    expect(h.api.release).toHaveBeenCalledWith(endpoint)
  })

  it("Service Worker が後から動き始めたら、調べ直して出す", async () => {
    browser.isRegistered = false
    render(settings())
    await inspected()
    expect(screen.queryByTestId("notification-section")).toBeNull()
    browser.isRegistered = true
    act(() => void browser.container.dispatchEvent(new Event("controllerchange")))
    expect(await section()).toBeInTheDocument()
  })
})

describe("ホームの案内", () => {
  // Scenario: 案内は 1 度だけ出る
  it("「あとで」を押すと消え、次に開いても出ない", async () => {
    render(home())
    fireEvent.click(await button("あとで"))
    expect(screen.queryByTestId("push-guide")).toBeNull()
    expect(browser.subscribe).not.toHaveBeenCalled()
    cleanup()
    h.api.config.mockClear()
    render(home())
    await inspected()
    expect(screen.queryByTestId("push-guide")).toBeNull()
  })

  it("「オンにする」を押すと登録し、断られても二度と出さない", async () => {
    render(home())
    fireEvent.click(await button("オンにする"))
    expect(browser.subscribe).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe("u1"))
    await waitFor(() => expect(h.api.register).toHaveBeenCalled())
    expect(screen.queryByTestId("push-guide")).toBeNull()
    expect(h.showError).not.toHaveBeenCalled()
  })

  it("登録に失敗したら知らせる", async () => {
    h.api.register.mockRejectedValue(new Error("x"))
    render(home())
    fireEvent.click(await button("オンにする"))
    await waitFor(() => expect(h.showError).toHaveBeenCalledWith("オンにできませんでした。もう一度お試しください"))
  })

  it("もう許可を決めた端末では出さない", async () => {
    browser.permission = "granted"
    render(home())
    await inspected()
    expect(screen.queryByTestId("push-guide")).toBeNull()
  })
})

describe("端末の通知欄に残った通知", () => {
  const notices = (state: Partial<NonNullable<typeof h.notifications>>) => {
    h.notifications = { canAsk: true, refetch, notices: [], unreadCount: 0, checkedAt: 1, ...state }
  }
  const close = () => browser.shown[0].close

  it("まだ見ていないお知らせがなくなったら閉じ、読み直してもなければまた閉じる", async () => {
    notices({ unreadCount: 1 })
    const view = render(home())
    await inspected()
    expect(close()).not.toHaveBeenCalled()
    notices({ unreadCount: 0 })
    view.rerender(home())
    await waitFor(() => expect(close()).toHaveBeenCalledTimes(1))
    // ほかの端末で見た後に、この端末を開いた
    notices({ checkedAt: 2 })
    view.rerender(home())
    await waitFor(() => expect(close()).toHaveBeenCalledTimes(2))
  })

  it("お知らせを最後に読んだ後に出た通知は、読み直すまで閉じない", async () => {
    browser.shown[0].data = { shownAt: 5 }
    notices({ checkedAt: 4 })
    const view = render(home())
    await inspected()
    // 通信が切れて戻った直後は、前に読んだ答えのまま
    notices({ checkedAt: 4, canAsk: false })
    view.rerender(home())
    notices({ checkedAt: 4 })
    view.rerender(home())
    await act(async () => {})
    expect(close()).not.toHaveBeenCalled()
    notices({ checkedAt: 6 })
    view.rerender(home())
    await waitFor(() => expect(close()).toHaveBeenCalledTimes(1))
  })

  it.each([
    ["お知らせをまだ読めていない", { notices: undefined }],
    ["サーバーに尋ねられない", { canAsk: false }],
  ])("%s 間は閉じない", async (_name, state) => {
    notices(state)
    render(home())
    await act(async () => {})
    expect(close()).not.toHaveBeenCalled()
  })
})

describe("Service Worker からの合図", () => {
  const signal = (type: string, ports: { postMessage: () => void }[] = []) =>
    act(() => void browser.container.dispatchEvent(Object.assign(new Event("message"), { data: { type }, ports })))

  // Scenario: 開いている画面があればそこで開く
  it("届いたらお知らせを読み直し、通知を押したら答えを返してお知らせの画面へ移る", async () => {
    render(home())
    await inspected()
    signal(NOTICES_CHANGED_MESSAGE)
    expect(refetch).toHaveBeenCalledTimes(1)
    expect(h.router.push).not.toHaveBeenCalled()
    const port = { postMessage: vi.fn() }
    signal(OPEN_NOTICES_MESSAGE, [port])
    expect(port.postMessage).toHaveBeenCalledWith(true)
    expect(h.router.push).toHaveBeenCalledWith("/notifications")
  })

  it("サーバーに尋ねられない間は、読み直さない", async () => {
    h.notifications = { canAsk: false, refetch }
    render(home())
    signal(NOTICES_CHANGED_MESSAGE)
    expect(refetch).not.toHaveBeenCalled()
    expect(h.api.config).not.toHaveBeenCalled()
  })
})
