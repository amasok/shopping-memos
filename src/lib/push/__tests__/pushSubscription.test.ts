import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FakePushBrowser, fakePublicKey } from "@/test/fakePush"
import { disableDevicePush, enableDevicePush, inspectDevicePush, PUSH_OWNER_KEY, releaseDevicePush } from "../pushSubscription"

/** 端末の購読・付け替え・後始末（#376 の 3.5） */
const api = vi.hoisted(() => ({ config: vi.fn(), register: vi.fn(), release: vi.fn() }))
vi.mock("../pushApi", () => ({ pushApi: api }))

const [A, B] = ["user-a", "user-b"]
const KEY = fakePublicKey(1)
const NEW_KEY = fakePublicKey(2)
const owner = () => localStorage.getItem(PUSH_OWNER_KEY)
const setOwner = (userId: string) => localStorage.setItem(PUSH_OWNER_KEY, userId)
const unauthorized = Object.assign(new Error("ログインが必要です"), { data: { code: "UNAUTHORIZED" } })
/** 外から終わらせる Promise */
function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

let browser: FakePushBrowser
const target = (inspectedOwner: string | null = null) => ({
  registration: browser.registration as unknown as ServiceWorkerRegistration,
  publicKey: KEY,
  owner: inspectedOwner,
})
const status = async (userId: string) => (await inspectDevicePush(userId))?.status

beforeEach(() => {
  localStorage.clear()
  browser = new FakePushBrowser()
  browser.install()
  api.config.mockReset().mockResolvedValue({ publicKey: KEY })
  api.register.mockReset().mockResolvedValue({ success: true })
  api.release.mockReset().mockResolvedValue({ success: true })
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  browser.uninstall()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("後始末", () => {
  // Scenario: ログアウトした端末に届かない
  it("ログアウトの後は、サーバーに尋ねずに購読を解き、出ている通知を閉じて、印を消す", async () => {
    setOwner(A)
    const subscription = browser.seed(KEY)
    await releaseDevicePush(A, { isSignedIn: false })
    expect(api.release).not.toHaveBeenCalled()
    expect(subscription.unsubscribe).toHaveBeenCalled()
    expect(browser.shown[0].close).toHaveBeenCalled()
    expect(owner()).toBeNull()
  })

  it("ほかの人がオンにした購読には触らない", async () => {
    setOwner(B)
    const subscription = browser.seed(KEY)
    await releaseDevicePush(A, { isSignedIn: true })
    expect(api.release).not.toHaveBeenCalled()
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(owner()).toBe(B)
  })

  // Scenario: ログアウトせずに別の人がログインしたら前の人に届かない
  it.each([
    ["後始末が先", () => releaseDevicePush(A, { isSignedIn: true }), () => status(B)],
    ["起動の確かめが先", () => status(B), () => releaseDevicePush(A, { isSignedIn: true })],
  ])("%s でも、前の人の登録と購読を 1 回だけ消し、今の人は「オフ」になる", async (_name, first, second) => {
    setOwner(A)
    const { endpoint, unsubscribe } = browser.seed(KEY)
    await Promise.all([first(), second()])
    expect(api.release.mock.calls).toEqual([[endpoint]])
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(owner()).toBeNull()
    expect(api.register).not.toHaveBeenCalled()
    expect(await status(B)).toBe("off")
  })

  it("サーバーが 401 を返したら、登録は消えているので失敗と数えない", async () => {
    setOwner(A)
    browser.seed(KEY)
    api.release.mockRejectedValue(unauthorized)
    await releaseDevicePush(A, { isSignedIn: true })
    expect(owner()).toBeNull()
  })

  it("サーバーが答えなくても 2 秒で購読を解き、印は残して次の起動でやり直す", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    setOwner(A)
    const { unsubscribe } = browser.seed(KEY)
    api.release.mockReturnValue(new Promise(() => {}))
    const releasing = releaseDevicePush(A, { isSignedIn: true })
    await vi.advanceTimersByTimeAsync(2_000)
    await releasing
    expect(unsubscribe).toHaveBeenCalled()
    expect(owner()).toBe(A)
    vi.useRealTimers()
    api.release.mockResolvedValue({ success: true })
    expect(await status(B)).toBe("off")
    expect(owner()).toBeNull()
  })

  it("購読を解けなければ、印を残す。解くのが終わらなくても 3 秒で戻る", async () => {
    setOwner(A)
    browser.seed(KEY)
    browser.unsubscribeResult = async () => false
    await releaseDevicePush(A, { isSignedIn: false })
    expect(owner()).toBe(A)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    browser.unsubscribeResult = () => new Promise(() => {})
    const releasing = releaseDevicePush(A, { isSignedIn: false })
    await vi.advanceTimersByTimeAsync(3_000)
    await expect(releasing).resolves.toBeUndefined()
  })

  it("サーバーを待つ間に、今の人がオンにしたか、本人が入り直したら、購読を解かない", async () => {
    let isBack = false
    for (const change of [() => setOwner(B), () => void (isBack = true)]) {
      setOwner(A)
      const { unsubscribe } = browser.seed(KEY)
      const answer = deferred()
      const asked = deferred()
      api.release.mockImplementation(() => {
        asked.resolve()
        return answer.promise
      })
      const releasing = releaseDevicePush(A, { isSignedIn: true, abortIf: () => isBack })
      await asked.promise
      change()
      answer.resolve()
      await releasing
      expect(unsubscribe).not.toHaveBeenCalled()
      expect(owner()).not.toBeNull()
    }
  })
})

describe("起動の確かめ", () => {
  // Scenario: ログインし直しても届き続ける
  it("本人がオンにしていれば、今の購読を 1 回登録し直す", async () => {
    setOwner(A)
    const { endpoint } = browser.seed(KEY)
    expect(await status(A)).toBe("on")
    expect(api.register.mock.calls).toEqual([[{ endpoint, p256dh: "p", auth: "a", expectedUserId: A }]])
    expect(browser.subscribe).not.toHaveBeenCalled()
  })

  // Scenario: 購読が消えていたら次の起動で直る
  it("購読が消えていて許可が残っていれば、購読し直して登録する", async () => {
    setOwner(A)
    expect(await status(A)).toBe("on")
    expect(api.register).toHaveBeenCalledWith(expect.objectContaining({ endpoint: browser.subscription!.endpoint }))
  })

  it("購読し直せない・許可が決まっていないときは「止まっています」にし、許可は求めない", async () => {
    setOwner(A)
    browser.permission = "default"
    expect(await status(A)).toBe("stopped")
    expect(browser.subscribe).not.toHaveBeenCalled()
    browser.permission = "granted"
    browser.subscribe.mockRejectedValue(new DOMException("x", "AbortError"))
    expect(await status(A)).toBe("stopped")
    expect(owner()).toBe(A)
  })

  it("新しい購読を登録できなければ、解いて「止まっています」にする。前からの購読なら「オン」のまま", async () => {
    setOwner(A)
    api.register.mockRejectedValue(new Error("Failed to fetch"))
    expect(await status(A)).toBe("stopped")
    expect(browser.subscription).toBeNull()
    browser.seed(KEY)
    expect(await status(A)).toBe("on")
    expect(browser.subscription).not.toBeNull()
  })

  it("サーバーの公開鍵が替わっていたら、購読し直す", async () => {
    setOwner(A)
    const old = browser.seed(NEW_KEY)
    expect(await status(A)).toBe("on")
    expect(old.unsubscribe).toHaveBeenCalled()
    expect(browser.subscription!.key).toBe(KEY)
  })

  it("登録している間にオフにされたら、後から着いた登録を消す", async () => {
    setOwner(A)
    const { endpoint } = browser.seed(KEY)
    api.register.mockImplementation(async () => localStorage.removeItem(PUSH_OWNER_KEY))
    expect(await status(A)).toBe("off")
    expect(api.release).toHaveBeenCalledWith(endpoint)
  })

  it("オンにしていない端末では、購読も登録もしない", async () => {
    expect(await status(A)).toBe("off")
    expect(browser.subscribe).not.toHaveBeenCalled()
    expect(api.register).not.toHaveBeenCalled()
  })

  it("サーバーに鍵がない・SW が登録されていなければ、使えない環境として null", async () => {
    browser.isRegistered = false
    expect(await inspectDevicePush(A)).toBeNull()
    browser.isRegistered = true
    api.config.mockResolvedValue({ publicKey: null })
    setOwner(B)
    browser.seed(KEY)
    expect(await inspectDevicePush(A)).toBeNull()
    // 前の人の購読は、鍵がなくても解く
    expect(browser.subscription).toBeNull()
  })

  it("断っている・対応していないブラウザを見分ける", async () => {
    browser.permission = "denied"
    expect(await status(A)).toBe("blocked")
    Reflect.deleteProperty(globalThis, "PushManager")
    expect(await status(A)).toBe("unsupported")
  })

  it.each([
    ["iPhone", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", 5],
    ["Mac と名乗る iPad", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5],
  ])("%s でホーム画面から開いていなければ案内し、ホーム画面からなら使える", async (_name, userAgent, touch) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent)
    Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: touch })
    expect(await status(A)).toBe("needs-install")
    vi.stubGlobal("matchMedia", () => ({ matches: true }))
    expect(await status(A)).toBe("off")
    Reflect.deleteProperty(navigator, "maxTouchPoints")
  })

  // Scenario: 古い Service Worker ではオンにさせない
  it("前の版の SW が答えなければ、オンにできない「更新が要る」にする", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    browser.isSupportedWorker = false
    const inspecting = inspectDevicePush(A)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await inspecting).toEqual({ status: "outdated", target: null })
  })
})

describe("オンとオフ", () => {
  it("オンにすると、何も待たずに購読し、登録して、本人の印を書く", async () => {
    browser.permission = "default"
    const enabling = enableDevicePush(A, target())
    // Safari は、押した処理の中で呼ばないと断る
    expect(browser.subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true }))
    expect(await enabling).toBe("on")
    expect(owner()).toBe(A)
    expect(api.register).toHaveBeenCalledTimes(1)
  })

  it("断られたら blocked、閉じただけなら off で、どちらも登録しない", async () => {
    for (const [answer, expected] of [["default", "off"], ["denied", "blocked"]] as const) {
      browser.permission = "default"
      browser.answer = answer
      expect(await enableDevicePush(A, target())).toBe(expected)
    }
    expect(api.register).not.toHaveBeenCalled()
    expect(owner()).toBeNull()
  })

  // Scenario: 登録に失敗したらオフに戻る
  it("登録できない・印を書けないときは、購読を解いて例外にする", async () => {
    api.register.mockRejectedValueOnce(new Error("x"))
    await expect(enableDevicePush(A, target())).rejects.toThrow()
    expect(browser.subscription).toBeNull()
    expect(owner()).toBeNull()
    api.register.mockClear()
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError")
    })
    await expect(enableDevicePush(A, target())).rejects.toThrow()
    expect(browser.subscription).toBeNull()
    expect(api.register).not.toHaveBeenCalled()
  })

  it("別のタブで今の人がオンにした後、前の人の古いタブで押しても、今の人の購読と印に触らない", async () => {
    setOwner(B)
    const { unsubscribe } = browser.seed(KEY)
    await expect(enableDevicePush(A, target(A))).rejects.toThrow()
    expect(await disableDevicePush(A)).toBe(false)
    expect(browser.subscribe).not.toHaveBeenCalled()
    expect(api.register).not.toHaveBeenCalled()

    // オンにしている途中で替わったとき
    localStorage.removeItem(PUSH_OWNER_KEY)
    api.register.mockImplementation(async () => {
      setOwner(B)
      throw unauthorized
    })
    await expect(enableDevicePush(A, target())).rejects.toThrow()
    // オフにしている途中で替わったとき
    setOwner(A)
    api.release.mockImplementation(async () => setOwner(B))
    expect(await disableDevicePush(A)).toBe(false)

    expect(unsubscribe).not.toHaveBeenCalled()
    expect(owner()).toBe(B)
  })

  it("前の人の解除に失敗して印が残った端末でも、今の人がオンにできる", async () => {
    setOwner(A)
    browser.seed(KEY)
    browser.unsubscribeResult = async () => false
    const push = await inspectDevicePush(B)
    expect(push).toMatchObject({ status: "off", target: { owner: A } })
    expect(await enableDevicePush(B, push!.target!)).toBe("on")
    expect(owner()).toBe(B)
  })

  it("前の鍵の購読が残っていても、解いてからオンにする", async () => {
    browser.seed(NEW_KEY)
    expect(await enableDevicePush(A, target())).toBe("on")
    expect(browser.subscription!.key).toBe(KEY)
  })

  // Scenario: オフにするとその端末だけに届かなくなる
  it("オフにすると、この端末の登録と購読を消し、次の起動でも戻らない", async () => {
    setOwner(A)
    const { endpoint } = browser.seed(KEY)
    expect(await disableDevicePush(A)).toBe(true)
    expect(api.release.mock.calls).toEqual([[endpoint]])
    expect(browser.subscription).toBeNull()
    expect(await status(A)).toBe("off")
    expect(api.register).not.toHaveBeenCalled()
  })

  it("サーバーか購読の片方を消せればオフにし、どちらも消せなければオンのまま失敗にする", async () => {
    setOwner(A)
    browser.seed(KEY)
    browser.unsubscribeResult = async () => false
    api.release.mockRejectedValue(new Error("x"))
    expect(await disableDevicePush(A)).toBe(false)
    expect(owner()).toBe(A)
    browser.unsubscribeResult = async () => true
    expect(await disableDevicePush(A)).toBe(true)
    expect(owner()).toBeNull()
  })
})
