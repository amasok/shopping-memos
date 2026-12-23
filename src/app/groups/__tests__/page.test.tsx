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
}))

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
  useGroups: () => ({ groups: [], isLoading: false, refetch: h.refetch }),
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

  it("グループへの参加の失敗はシートの中に出す", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-join-button"))
    fireEvent.change(await screen.findByTestId("group-join-code-input"), { target: { value: "ABCDEF" } })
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
