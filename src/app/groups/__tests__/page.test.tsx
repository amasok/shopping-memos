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

vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "u1" }, isLoading: false, login: vi.fn() }),
}))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false, refetch: h.refetch }),
}))
vi.mock("@/infrastructure/trpc/client", () => ({
  trpc: {
    identity: {
      createGroup: { useMutation: () => ({ mutateAsync: h.createGroup }) },
      joinByInviteCode: { useMutation: () => ({ mutateAsync: h.joinByInviteCode }) },
    },
  },
}))

import GroupsPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"

function renderPage() {
  return render(
    <ToastProvider>
      <GroupsPage />
    </ToastProvider>
  )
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
