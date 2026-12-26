// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  handlePush,
  NOTICES_CHANGED_MESSAGE,
  notificationFor,
  OPEN_NOTICES_MESSAGE,
  openNotices,
  type AppWindow,
  type PushScope,
} from "../pushMessages"

/** プッシュを受けたときと、通知を押したとき（#376 の 3.4） */
const UNKNOWN = "新しいお知らせがあります"
const body = (c: unknown, rest: object = {}) => JSON.stringify({ v: 1, c, ...rest })

/** answers が false なら、答えない前の版の画面 */
const appWindow = (answers = true) => ({
  postMessage: vi.fn((_message: unknown, [port]: Transferable[]) => {
    if (answers) (port as MessagePort | undefined)?.postMessage(true)
  }),
  focus: vi.fn(async () => {}),
})
const scopeWith = (windows: AppWindow[]) => ({
  showNotification: vi.fn<PushScope["showNotification"]>(async () => {}),
  listWindows: vi.fn(async () => windows),
  openWindow: vi.fn(async () => {}),
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe("通知の文", () => {
  it.each([
    ["", "/icons/icon-192x192.png"],
    ["preview", "/icons/preview/icon-192x192.png"],
  ])("通知のアイコンで Preview と本番を見分けられる（NEXT_PUBLIC_APP_ENV=%o）", (appEnv, icon) => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", appEnv)
    expect(notificationFor(body("group")).options.icon).toBe(icon)
  })

  it.each<[category: string, title: string, renotify?: boolean]>([
    ["join_request", "グループへの参加の申し込みが届いています"],
    ["rekey_request", "グループの鍵の渡し直しを頼まれています"],
    ["invite", "グループへの招待が届いています"],
    ["group", "グループについてのお知らせがあります"],
    // Scenario: 安全のお知らせは中身を書かない
    ["safety", "アカウントについての大事なお知らせがあります", true],
    // Scenario: 追加がすぐ届く（文の分）
    ["agent", "外部のエージェントが買い物メモに書き込みました", true],
  ])("区分 %s の文と、置き換えるときに鳴らし直すか", (category, title, renotify = false) => {
    expect(notificationFor(body(category))).toEqual({
      title,
      options: { icon: expect.any(String), tag: category, renotify },
    })
  })

  // Scenario: 読めない中身でも通知を出す
  it.each([null, "", "{", "null", "1", "[]", body(undefined), body("later"), body("toString"), body(["group"])])(
    "読めない・知らない中身 %s でも、決まった文にする",
    (value) => {
      expect(notificationFor(value).title).toBe(UNKNOWN)
    }
  )

  it("本文に入っていた文や URL は使わない", () => {
    const shown = notificationFor(body("group", { title: "だます文", url: "https://example.com/" }))
    expect(JSON.stringify(shown)).not.toMatch(/だます|example/)
  })
})

describe("プッシュを受けたとき", () => {
  it("通知を 1 つ出し、開いている全部の画面に、読み直す合図を送る", async () => {
    const windows = [appWindow(), appWindow()]
    const scope = scopeWith(windows)
    await handlePush(scope, () => body("invite"))
    expect(scope.showNotification).toHaveBeenCalledTimes(1)
    // 画面が、読んだ後に出た通知を見分けるための時刻
    expect(scope.showNotification.mock.calls[0][1].data).toEqual({ shownAt: expect.any(Number) })
    for (const { postMessage } of windows) {
      expect(postMessage).toHaveBeenCalledWith({ type: NOTICES_CHANGED_MESSAGE }, [])
    }
  })

  it("中身を読む処理や画面への合図が失敗しても、通知は出す", async () => {
    const scope = scopeWith([])
    scope.listWindows.mockRejectedValue(new Error("x"))
    await handlePush(scope, () => {
      throw new Error("x")
    })
    expect(scope.showNotification).toHaveBeenCalledWith(UNKNOWN, expect.anything())
  })
})

describe("通知を押したとき", () => {
  // Scenario: 押すとお知らせの画面が開く
  it("開いている画面がなければ、お知らせの画面を新しく開く", async () => {
    const scope = scopeWith([])
    await openNotices(scope)
    expect(scope.openWindow.mock.calls).toEqual([["/notifications"]])
  })

  // Scenario: 開いている画面があればそこで開く
  it("開いている画面が答えたら、その画面だけを前に出し、新しく開かない", async () => {
    const [first, second] = [appWindow(), appWindow()]
    const scope = scopeWith([first, second])
    await openNotices(scope)
    expect(first.postMessage).toHaveBeenCalledWith({ type: OPEN_NOTICES_MESSAGE }, [expect.anything()])
    expect(first.focus).toHaveBeenCalledTimes(1)
    expect(second.postMessage).not.toHaveBeenCalled()
    expect(scope.openWindow).not.toHaveBeenCalled()
  })

  it("画面が 1 秒答えなければ、前に出さずに新しく開く", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const silent = appWindow(false)
    const scope = scopeWith([silent])
    const opening = openNotices(scope)
    await vi.advanceTimersByTimeAsync(999)
    expect(scope.openWindow).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await opening
    expect(scope.openWindow).toHaveBeenCalledTimes(1)
    expect(silent.focus).not.toHaveBeenCalled()
  })
})
