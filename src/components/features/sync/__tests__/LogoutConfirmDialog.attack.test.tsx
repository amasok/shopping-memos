import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"

/**
 * 未送信の変更があるときのログアウトの確認を壊しにいくテスト（#62 O9 段階 3）。
 * すべての端末からのログアウト（AccountActions）でも件数の確認が出ること、同期の失敗・二重押し
 */
const state = vi.hoisted(() => ({
  queue: 2,
  sync: vi.fn(async () => {}),
  logoutAll: vi.fn(async (_o: { discard?: boolean }) => {}),
}))

vi.mock("@/hooks/useOnlineOnly", () => ({ useOnlineOnly: () => ({ disabled: false, hint: null }) }))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "u1", name: "ママ", email: "m@example.com" }, logoutAllDevices: state.logoutAll, refresh: async () => {} }),
}))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ engine: {}, sync: state.sync }) }))
vi.mock("@/infrastructure/trpc/client", () => ({
  trpc: { identity: { updateProfile: { useMutation: () => ({ mutateAsync: async () => ({}), isPending: false }) } } },
}))
vi.mock("@/lib/auth/deviceCleanup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/deviceCleanup")>()),
  countQueue: async () => state.queue,
}))

import { UnsentChangesError } from "@/lib/auth/deviceCleanup"
import { AccountActions } from "@/components/features/settings/AccountActions"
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

beforeEach(() => {
  state.queue = 2
  state.sync.mockReset().mockResolvedValue(undefined)
  state.logoutAll.mockReset().mockImplementation(async (o) => {
    if (!o.discard && state.queue > 0) throw new UnsentChangesError(state.queue)
  })
})

const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el)
  })
}

describe("すべての端末からのログアウト（AccountActions）の未送信の確認", () => {
  it("未送信があると件数を示す確認を出し、選ぶまでサーバーに何も送らない", async () => {
    render(<AccountActions />)
    await click(screen.getByTestId("logout-all-devices-button"))
    expect(screen.getByTestId("logout-unsent-dialog")).toHaveTextContent("送っていない変更が 2 件あります")
    expect(state.logoutAll).not.toHaveBeenCalled()
  })

  it("破棄してログアウトは discard: true で呼び、キャンセルは呼ばない", async () => {
    render(<AccountActions />)
    await click(screen.getByTestId("logout-all-devices-button"))
    await click(screen.getByText("キャンセル", { selector: "[data-testid='logout-unsent-dialog'] button" }))
    expect(state.logoutAll).not.toHaveBeenCalled()
    await click(screen.getByTestId("logout-all-devices-button"))
    await click(screen.getByTestId("logout-discard-then-logout"))
    expect(state.logoutAll).toHaveBeenCalledWith({ discard: true })
  })

  it("同期してからログアウトで、同期後も変更が残れば件数を示してログアウトしない", async () => {
    render(<AccountActions />)
    await click(screen.getByTestId("logout-all-devices-button"))
    await click(screen.getByTestId("logout-sync-then-logout"))
    expect(state.sync).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("logout-unsent-remaining")).toHaveTextContent("送れなかった変更が 2 件あります")
    expect(state.logoutAll).not.toHaveBeenCalled()
  })

  it("同期の途中に件数が増減しても、同期後の件数（1 件）をそのまま示す", async () => {
    state.sync.mockImplementation(async () => {
      state.queue = 1
    })
    render(<AccountActions />)
    await click(screen.getByTestId("logout-all-devices-button"))
    await click(screen.getByTestId("logout-sync-then-logout"))
    expect(screen.getByTestId("logout-unsent-remaining")).toHaveTextContent("送れなかった変更が 1 件あります")
  })

  it("同期が例外を投げても、ログアウトせず、ボタンが押せないままにならない", async () => {
    state.sync.mockRejectedValue(new Error("network"))
    const unhandled: unknown[] = []
    const handler = (e: PromiseRejectionEvent) => unhandled.push(e.reason)
    window.addEventListener("unhandledrejection", handler)
    render(<AccountActions />)
    await click(screen.getByTestId("logout-all-devices-button"))
    await click(screen.getByTestId("logout-sync-then-logout"))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    window.removeEventListener("unhandledrejection", handler)
    expect(state.logoutAll).not.toHaveBeenCalled()
    expect(screen.getByTestId("logout-discard-then-logout")).not.toBeDisabled()
    // 失敗はユーザーに見えること（残った件数かエラーの知らせ）
    const visible = screen.queryByTestId("logout-unsent-remaining") ?? screen.queryByTestId("logout-all-devices-error")
    expect(visible).not.toBeNull()
  })

  it("破棄の途中（busy）に、キャンセルや破棄をもう一度押しても logout は 1 回だけ", async () => {
    let finish: () => void = () => {}
    state.logoutAll.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)))
    render(<AccountActions />)
    await click(screen.getByTestId("logout-all-devices-button"))
    await click(screen.getByTestId("logout-discard-then-logout"))
    await click(screen.getByTestId("logout-discard-then-logout"))
    expect(state.logoutAll).toHaveBeenCalledTimes(1)
    await act(async () => finish())
  })
})

describe("useLogoutFlow", () => {
  function Harness({ onLogout }: { onLogout: (o: { discard?: boolean }) => Promise<void> }) {
    const [failed, setFailed] = useState(false)
    const flow = useLogoutFlow({ title: "t", message: "m", confirmLabel: "ログアウト", disabled: false, onLogout, onError: () => setFailed(true) })
    return (
      <div>
        <button onClick={() => void flow.start()}>start</button>
        {failed && <p>failed</p>}
        {flow.dialogs}
      </div>
    )
  }

  it("件数なしの確認のあとに 500 のようなエラーで失敗したら、onError を呼び、未送信の確認には切り替えない", async () => {
    state.queue = 0
    const logout = vi.fn(async () => {
      throw new Error("500")
    })
    render(<Harness onLogout={logout} />)
    await click(screen.getByText("start"))
    await click(screen.getAllByText("ログアウト").at(-1)!)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(screen.getByText("failed")).toBeInTheDocument()
    expect(screen.queryByTestId("logout-unsent-dialog")).toBeNull()
  })
})
