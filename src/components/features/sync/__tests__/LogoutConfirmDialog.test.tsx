import { describe, it, expect, vi, afterEach, beforeAll, beforeEach } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"

/**
 * 未送信の変更があるときのログアウトの確認（#62 O9 の D4。tasks 3.4）
 */
const state = vi.hoisted(() => ({
  queue: 0,
  engine: {} as object | null,
  calls: [] as string[],
  sync: vi.fn(async () => {}),
  countFails: false,
  /** 端末の DB を開けず、終わらない読み（#354） */
  countHangs: false,
  hasCopy: async () => false,
  readCopy: async () => null as { phase: string } | null,
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "u1" } }) }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ engine: state.engine, sync: state.sync }) }))
vi.mock("@/lib/auth/deviceCleanup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/deviceCleanup")>()
  return {
    ...actual,
    countQueue: async () => {
      if (state.countFails) throw new Error("idb")
      // 本物の countQueue は、中で期限を付ける
      if (state.countHangs) return actual.withinUserDbTimeout(new Promise<number>(() => {}))
      return state.queue
    },
    hasResetCopy: () => state.hasCopy(),
  }
})
vi.mock("@/infrastructure/sync/resetCopy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/infrastructure/sync/resetCopy")>()),
  readResetCopyView: () => state.readCopy(),
}))

import { UnsentChangesError } from "@/lib/auth/deviceCleanup"
import { logoutFailedMessage, useLogoutFlow, type LogoutFailure } from "../LogoutConfirmDialog"

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: () => void }
  proto.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "")
  }
  proto.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open")
  }
})

const logout = vi.fn(async (options: { discard?: boolean }) => {
  state.calls.push(`logout:${options.discard ? "discard" : "keep"}`)
  // 破棄の指定なしでキューが残っていれば止まる（AuthContext の logout と同じ）
  if (!options.discard && state.queue > 0) throw new UnsentChangesError(state.queue)
})

function Harness({ disabled = false }: { disabled?: boolean }) {
  const [failed, setFailed] = useState<LogoutFailure | null>(null)
  const flow = useLogoutFlow({
    title: "ログアウト",
    message: "ログアウトしますか？ログアウトすると、この端末はゲストの状態に戻ります。",
    confirmLabel: "ログアウト",
    disabled,
    onLogout: logout,
    onError: setFailed,
  })
  return (
    <div>
      <button disabled={flow.pending} onClick={() => void flow.start()}>
        start
      </button>
      {failed && <p>failed</p>}
      {failed && <p data-testid="reason">{logoutFailedMessage(failed)}</p>}
      {flow.dialogs}
    </div>
  )
}

async function start() {
  await act(async () => {
    fireEvent.click(screen.getByText("start"))
  })
}

beforeEach(() => {
  state.queue = 0
  state.engine = {}
  state.calls = []
  state.countFails = false
  state.countHangs = false
  state.hasCopy = async () => false
  state.readCopy = async () => null
  state.sync.mockReset().mockImplementation(async () => {
    state.calls.push("sync")
  })
  logout.mockClear()
})

describe("LogoutConfirmDialog", () => {
  it("未送信の変更があるとログアウトの前に件数を示して選ばせる", async () => {
    state.queue = 3
    render(<Harness />)
    await start()
    expect(screen.getByText("送っていない変更があります")).toBeInTheDocument()
    expect(screen.getByText("送っていない変更が 3 件あります。ログアウトすると失われます。")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "同期してからログアウト" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "破棄してログアウト" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "キャンセル" })).toBeInTheDocument()
    expect(logout).not.toHaveBeenCalled()
  })

  it("同期してからログアウトすると送ってからログアウトする", async () => {
    state.queue = 2
    state.sync.mockImplementation(async () => {
      state.calls.push("sync")
      state.queue = 0
    })
    render(<Harness />)
    await start()
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "同期してからログアウト" })))
    expect(state.calls).toEqual(["sync", "logout:keep"])
  })

  it("同期しても変更が残ればログアウトしない", async () => {
    state.queue = 1
    render(<Harness />)
    await start()
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "同期してからログアウト" })))
    expect(state.calls).toEqual(["sync"])
    expect(screen.getByRole("alert")).toHaveTextContent("送れなかった変更が 1 件あります")
    expect(screen.getByTestId("logout-unsent-dialog")).toBeInTheDocument()
  })

  it("破棄してログアウトすると送らずにログアウトする", async () => {
    state.queue = 2
    render(<Harness />)
    await start()
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "破棄してログアウト" })))
    expect(state.calls).toEqual(["logout:discard"])
    expect(state.sync).not.toHaveBeenCalled()
  })

  it("キャンセルするとログアウトしない", async () => {
    state.queue = 2
    render(<Harness />)
    await start()
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }))
    expect(logout).not.toHaveBeenCalled()
    expect(screen.queryByTestId("logout-unsent-dialog")).toBeNull()
  })

  it("同期エンジンがなくてもユーザー DB の件数で確認を出す（同期のボタンは出さない）", async () => {
    state.queue = 2
    state.engine = null
    render(<Harness />)
    await start()
    expect(screen.getByText("送っていない変更が 2 件あります。ログアウトすると失われます。")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "同期してからログアウト" })).toBeNull()
  })

  it("変更がなければ今の確認のダイアログを出す", async () => {
    render(<Harness />)
    await start()
    expect(screen.getByText("ログアウトしますか？ログアウトすると、この端末はゲストの状態に戻ります。")).toBeInTheDocument()
    expect(screen.queryByTestId("logout-unsent-dialog")).toBeNull()
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "ログアウト" })))
    expect(state.calls).toEqual(["logout:keep"])
  })

  it("今の確認のあとに変更が増えていたら、件数の確認に切り替える", async () => {
    render(<Harness />)
    await start()
    state.queue = 1
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "ログアウト" })))
    expect(screen.getByText("送っていない変更が 1 件あります。ログアウトすると失われます。")).toBeInTheDocument()
  })

  it("ログアウトに失敗したら閉じて知らせる", async () => {
    state.queue = 1
    logout.mockImplementationOnce(async () => {
      throw new Error("500")
    })
    render(<Harness />)
    await start()
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "破棄してログアウト" })))
    expect(screen.getByText("failed")).toBeInTheDocument()
    expect(screen.queryByTestId("logout-unsent-dialog")).toBeNull()
  })

  it("件数を数えられなければログアウトせずに知らせる", async () => {
    state.countFails = true
    render(<Harness />)
    await start()
    expect(screen.getByText("failed")).toBeInTheDocument()
    expect(logout).not.toHaveBeenCalled()
  })

  it("オフラインになったら確認を閉じる", async () => {
    state.queue = 1
    const { rerender } = render(<Harness />)
    await start()
    rerender(<Harness disabled />)
    expect(screen.queryByTestId("logout-unsent-dialog")).toBeNull()
  })
})

/** #354 の D2 */
describe("端末の DB を読めないときのログアウト", () => {
  const TIMEOUT_TEXT = "ログアウトできませんでした。ほかのタブとホーム画面のアプリを全部閉じて、開き直してください"
  const NETWORK_TEXT = "ログアウトできませんでした。通信を確かめてもう一度お試しください"
  const hang = <T,>() => new Promise<T>(() => {})
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole("button", { name })))
  const expectStopped = () => {
    expect(screen.getByTestId("reason").textContent).toBe(TIMEOUT_TEXT)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(logout).not.toHaveBeenCalled()
    expect(screen.getByText("start")).toBeEnabled()
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("件数を数えられなければログアウトせずに案内を出す", async () => {
    state.countHangs = true
    render(<Harness />)
    await start()
    await wait(4_999)
    expect(screen.queryByTestId("reason")).toBeNull()
    await wait(1)
    expectStopped()
  })

  it("作り直しの写しを確かめられなければログアウトせずに案内を出す", async () => {
    state.hasCopy = hang
    render(<Harness />)
    await start()
    await wait(5_000)
    expectStopped()
  })

  it("消えると確かめた写しの状態を読めなければログアウトせずに案内を出す", async () => {
    state.hasCopy = async () => true
    state.readCopy = hang
    render(<Harness />)
    await start()
    await press("消してログアウトに進む")
    expect(screen.getByText("start")).toBeDisabled()
    await wait(5_000)
    expectStopped()
  })

  it.each([
    ["変更がないとき", 0, "ログアウト"],
    ["変更を破棄するとき", 2, "破棄してログアウト"],
  ])("確認の後に写しの状態を読めなければログアウトしない（%s）", async (_, queue, button) => {
    state.queue = queue
    state.hasCopy = async () => true
    state.readCopy = async () => ({ phase: "ask" })
    render(<Harness />)
    await start()
    await press("消してログアウトに進む")
    state.readCopy = hang
    await press(button)
    await wait(5_000)
    expectStopped()
  })

  it("確かめている間はログアウトのボタンを押せない", async () => {
    state.countHangs = true
    render(<Harness />)
    expect(screen.getByText("start")).toBeEnabled()
    await start()
    expect(screen.getByText("start")).toBeDisabled()
    await wait(5_000)
    expect(screen.getByText("start")).toBeEnabled()

    state.countHangs = false
    await start()
    expect(screen.getByRole("button", { name: "ログアウト" })).toBeInTheDocument()
    expect(screen.getByText("start")).toBeEnabled()
  })

  it("確認の後は、ログアウトが終わるまでボタンを押せない", async () => {
    let finish = () => {}
    logout.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
    render(<Harness />)
    await start()
    await press("ログアウト")
    expect(screen.getByText("start")).toBeDisabled()
    await act(async () => finish())
    expect(screen.getByText("start")).toBeEnabled()
  })

  it("同期してからログアウトで数え直せなければ案内を出す", async () => {
    state.queue = 1
    render(<Harness />)
    await start()
    state.countHangs = true
    await press("同期してからログアウト")
    await wait(5_000)
    expect(state.calls).toEqual(["sync"])
    expectStopped()
  })

  it("通信の失敗では、通信を確かめる今の案内を出す", async () => {
    logout.mockRejectedValueOnce(new Error("500"))
    render(<Harness />)
    await start()
    await press("ログアウト")
    expect(screen.getByTestId("reason").textContent).toBe(NETWORK_TEXT)
  })
})
