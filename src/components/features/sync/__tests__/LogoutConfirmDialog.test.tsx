import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest"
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
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "u1" } }) }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ engine: state.engine, sync: state.sync }) }))
vi.mock("@/lib/auth/deviceCleanup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/deviceCleanup")>()),
  countQueue: async () => {
    if (state.countFails) throw new Error("idb")
    return state.queue
  },
}))

import { UnsentChangesError } from "@/lib/auth/deviceCleanup"
import { useLogoutFlow } from "../LogoutConfirmDialog"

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
  const [failed, setFailed] = useState(false)
  const flow = useLogoutFlow({
    title: "ログアウト",
    message: "ログアウトしますか？ログアウトすると、この端末はゲストの状態に戻ります。",
    confirmLabel: "ログアウト",
    disabled,
    onLogout: logout,
    onError: () => setFailed(true),
  })
  return (
    <div>
      <button onClick={() => void flow.start()}>start</button>
      {failed && <p>failed</p>}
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
