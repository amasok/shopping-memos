import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * グループの一覧の書き込みの失敗（#259。openspec の ui-feedback）。
 * tRPC の mutation をモックして失敗させ、トーストとシートが残ることを確かめる
 */
const h = vi.hoisted(() => ({
  createGroup: vi.fn(),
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
vi.mock("@/components/features/groups/GroupEncryptionSetup", () => ({ GroupEncryptionSetup: () => null }))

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
  h.refetch.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("グループの一覧の書き込みの失敗 (attack)", () => {
  it("作成に失敗したあと押し直して成功するとシートが閉じる", async () => {
    h.createGroup.mockReset().mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce({ id: "g" })
    renderPage()
    fireEvent.click(screen.getByTestId("group-create-button"))
    fireEvent.change(await screen.findByTestId("group-create-name-input"), { target: { value: "家族" } })
    fireEvent.click(screen.getByTestId("group-create-submit"))
    await screen.findByRole("alert")
    await waitFor(() => expect(screen.getByTestId("group-create-submit")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("group-create-submit"))
    await waitFor(() => expect(screen.queryByTestId("group-create-name-input")).toBeNull())
  })

  it("作れた後の一覧の取り直しに失敗しても、作成の失敗とは知らせない（押し直して 2 つ作らない）", async () => {
    h.createGroup.mockReset().mockResolvedValue(undefined)
    h.refetch.mockReset().mockRejectedValue(new Error("network"))
    renderPage()
    fireEvent.click(screen.getByTestId("group-create-button"))
    fireEvent.change(await screen.findByTestId("group-create-name-input"), { target: { value: "家族" } })
    fireEvent.click(screen.getByTestId("group-create-submit"))
    await waitFor(() => expect(screen.queryByTestId("group-create-name-input")).toBeNull())
    expect(screen.queryByRole("alert")).toBeNull()
    expect(h.createGroup).toHaveBeenCalledTimes(1)
  })

  it("オフラインの文言を出し、サーバーのメッセージは出さない", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    h.createGroup.mockReset().mockRejectedValue(new Error("SECRET-DETAIL"))
    renderPage()
    fireEvent.click(screen.getByTestId("group-create-button"))
    fireEvent.change(await screen.findByTestId("group-create-name-input"), { target: { value: "家族" } })
    fireEvent.click(screen.getByTestId("group-create-submit"))
    expect(await screen.findByRole("alert")).toHaveTextContent("オフラインのためグループを作成できませんでした。通信できるところでもう一度お試しください")
    expect(document.body.textContent).not.toContain("SECRET-DETAIL")
  })
})
