import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * グループの一覧の書き込みの失敗（#259。openspec の ui-feedback）。
 * tRPC の mutation をモックして失敗させ、トーストとシートが残ることを確かめる
 */
const h = vi.hoisted(() => ({
  createGroup: vi.fn(),
  joinByInviteCode: vi.fn(),
  refetch: vi.fn(),
  isGroupsLoading: false,
  scannerMounted: vi.fn(),
  scannerUnmounted: vi.fn(),
}))
vi.mock("@/components/features/groups/GroupQrScanner", async () => {
  const { useEffect } = await import("react")
  return {
    GroupQrScanner: ({ onJoined, onClose }: { onJoined: (name: string) => void; onClose: () => void }) => {
      useEffect(() => {
        h.scannerMounted()
        return () => void h.scannerUnmounted()
      }, [])
      const join = () => {
        onJoined("家族")
        onClose()
      }
      return <button onClick={join}>読み取りの部品</button>
    },
  }
})

// オフラインのときの無効化（#62 O9 の D6）。判定は useConnectivity.test.ts で確かめる
const onlineOnly = vi.hoisted(() => ({ disabled: false }))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: onlineOnly.disabled, hint: onlineOnly.disabled ? "オンラインのときに使えます" : null }),
}))
vi.mock("@/components/features/groups/ReceivedInvites", () => ({ ReceivedInvites: () => null }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "u1" }, isLoading: false, login: vi.fn() }),
}))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: h.isGroupsLoading, refetch: h.refetch }),
  useCreateGroup: () => h.createGroup,
}))
vi.mock("@/infrastructure/trpc/client", () => ({
  trpc: {
    identity: {
      joinByInviteCode: { useMutation: () => ({ mutateAsync: h.joinByInviteCode }) },
    },
  },
}))

import GroupsPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"

function GroupsPageForRerender() {
  return (
    <ToastProvider>
      <GroupsPage />
    </ToastProvider>
  )
}

function renderPage() {
  return render(<GroupsPageForRerender />)
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  h.createGroup.mockReset().mockRejectedValue(new Error("internal detail"))
  h.joinByInviteCode.mockReset().mockRejectedValue(new Error("招待コードが無効です"))
  h.refetch.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("QR コードの読み取り（#300）", () => {
  beforeEach(() => {
    h.isGroupsLoading = false
    h.scannerMounted.mockReset()
    h.scannerUnmounted.mockReset()
  })
  const openScanner = async () => {
    const view = renderPage()
    fireEvent.click(screen.getByTestId("group-join-button"))
    fireEvent.click(await screen.findByTestId("group-qr-scan-button"))
    await screen.findByText("読み取りの部品")
    return view
  }

  it("参加の後の同期で一覧が読み込み中になっても、作り直さない（カメラをまた開かない）", async () => {
    const { rerender } = await openScanner()
    h.isGroupsLoading = true
    rerender(<GroupsPageForRerender />)
    h.isGroupsLoading = false
    rerender(<GroupsPageForRerender />)
    expect(h.scannerMounted).toHaveBeenCalledTimes(1)
    expect(h.scannerUnmounted).not.toHaveBeenCalled()
  })

  it("参加したら、シートを閉じて知らせる", async () => {
    await openScanner()
    fireEvent.click(screen.getByText("読み取りの部品"))
    expect(await screen.findByText("「家族」に参加しました")).toBeInTheDocument()
    expect(h.scannerUnmounted).toHaveBeenCalled()
  })

  it("シートを閉じると、閉じる動きを待たずに外す（カメラを止める）", async () => {
    await openScanner()
    fireEvent.click(screen.getByTestId("bottom-sheet-close"))
    expect(h.scannerUnmounted).toHaveBeenCalled()
  })
})

describe("参加のシートの招待コード", () => {
  it("最初は畳んであり、押すと開く。開き直すとまた畳んである", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-join-button"))
    const toggle = await screen.findByRole("button", { name: "招待コードをお持ちの方" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId("group-join-code-input")).toBeNull()
    expect(screen.getByRole("button", { name: "QR コードを読み取る" })).toBeVisible()

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId("group-join-code-input")).toBeVisible()

    fireEvent.click(screen.getByTestId("bottom-sheet-close"))
    fireEvent.click(screen.getByTestId("group-join-button"))
    expect(await screen.findByTestId("group-join-code-toggle")).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId("group-join-code-input")).toBeNull()
  })

  it("畳んであるときも、Tab はシートの中で回る", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-join-button"))
    const toggle = await screen.findByTestId("group-join-code-toggle")
    const close = screen.getByTestId("bottom-sheet-close")
    toggle.focus()
    fireEvent.keyDown(toggle, { key: "Tab" })
    expect(close).toHaveFocus()
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true })
    expect(toggle).toHaveFocus()
  })

  it("参加を送っている間は畳めない（失敗の文が隠れない）", async () => {
    let fail: (error: Error) => void = () => {}
    h.joinByInviteCode.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    renderPage()
    fireEvent.click(screen.getByTestId("group-join-button"))
    const toggle = await screen.findByTestId("group-join-code-toggle")
    fireEvent.click(toggle)
    fireEvent.change(screen.getByTestId("group-join-code-input"), { target: { value: "ABCDEF" } })
    fireEvent.click(screen.getByTestId("group-join-submit"))
    expect(toggle).toBeDisabled()
    fail(new Error("招待コードが無効です"))
    expect(await screen.findByTestId("group-join-error")).toHaveTextContent("招待コードが無効です")
    expect(toggle).toBeEnabled()
  })
})

describe("グループの一覧の書き込みの失敗（#259）", () => {
  it("グループの作成に失敗するとシートは開いたまま", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-create-button"))
    fireEvent.change(await screen.findByTestId("group-create-name-input"), { target: { value: "家族" } })
    fireEvent.click(screen.getByTestId("group-create-submit"))

    expect(await screen.findByRole("alert")).toHaveTextContent("グループを作成できませんでした。もう一度お試しください")
    expect(screen.getByTestId("group-create-name-input")).toHaveValue("家族")
    await waitFor(() => expect(screen.getByTestId("group-create-submit")).not.toBeDisabled())
  })

  it("上限を超える名前では作らず、欄に理由を出す（#388）", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-create-button"))
    const input = await screen.findByTestId("group-create-name-input")
    fireEvent.change(input, { target: { value: "あ".repeat(51) } })
    fireEvent.click(screen.getByTestId("group-create-submit"))
    // 作ろうとして失敗した知らせではなく、欄の理由だけが出る
    expect((await screen.findAllByRole("alert")).map((alert) => alert.textContent)).toEqual(["グループ名は 50 文字までです"])
    expect(input).toHaveAccessibleDescription("グループ名は 50 文字までです")
    fireEvent.change(input, { target: { value: "家族" } })
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("グループへの参加の失敗はシートの中に出す", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-join-button"))
    fireEvent.click(await screen.findByTestId("group-join-code-toggle"))
    fireEvent.change(screen.getByTestId("group-join-code-input"), { target: { value: "ABCDEF" } })
    fireEvent.click(screen.getByTestId("group-join-submit"))

    expect(await screen.findByTestId("group-join-error")).toHaveTextContent("招待コードが無効です")
    expect(screen.queryByTestId("toast")).toBeNull()
  })
})

describe("オフラインのときのグループの作成と参加（#62 O9 の D6）", () => {
  afterEach(() => {
    onlineOnly.disabled = false
  })

  it("オフラインではグループの作成と参加が押せず、オンラインのときに使えますが出る", () => {
    onlineOnly.disabled = true
    renderPage()
    const create = screen.getByTestId("group-create-button")
    const join = screen.getByTestId("group-join-button")
    expect(create).toBeDisabled()
    expect(join).toBeDisabled()
    const hint = screen.getByTestId("online-only-hint")
    expect(hint).toHaveTextContent("オンラインのときに使えます")
    expect(create).toHaveAttribute("aria-describedby", hint.id)
    expect(join).toHaveAttribute("aria-describedby", hint.id)
  })

  it("オンラインに戻るとグループの作成が押せる", () => {
    onlineOnly.disabled = true
    const { rerender } = renderPage()
    expect(screen.getByTestId("group-create-button")).toBeDisabled()
    onlineOnly.disabled = false
    rerender(<GroupsPageForRerender />)
    expect(screen.getByTestId("group-create-button")).not.toBeDisabled()
    expect(screen.queryByTestId("online-only-hint")).toBeNull()
  })

  it("シートを開いたあとにオフラインになると作成を送れない", () => {
    const { rerender } = renderPage()
    fireEvent.click(screen.getByTestId("group-create-button"))
    fireEvent.change(screen.getByTestId("group-create-name-input"), { target: { value: "家族" } })
    onlineOnly.disabled = true
    rerender(<GroupsPageForRerender />)
    expect(screen.getByTestId("group-create-submit")).toBeDisabled()
  })
})
