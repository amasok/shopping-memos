import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * オフラインのときのグループの詳細（#62 O9 の D6）: ボタンだけでなく、キーボード（Enter）からも送らない
 */
const h = vi.hoisted(() => ({
  updateGroup: vi.fn(),
  onlineOnly: { disabled: false },
}))

vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: h.onlineOnly.disabled, hint: h.onlineOnly.disabled ? "オンラインのときに使えます" : null }),
}))
vi.mock("@/components/features/groups/GroupEncryptionSetup", () => ({ GroupEncryptionSetup: () => null }))
vi.mock("@/components/features/groups/GroupDepartureNotice", () => ({ GroupDepartureNotice: () => null }))
vi.mock("@/components/features/groups/GroupReadiness", () => ({ GroupReadiness: () => null }))
vi.mock("@/components/features/sync/ConnectionBanner", () => ({ ConnectionBanner: () => null }))
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "g1" }), useRouter: () => ({ push: vi.fn() }) }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "owner-1" } }) }))
const group = { id: "g1", name: "家族", inviteCode: "ABCDEF", inviteEnabled: true, inviteCodeExpiresAt: new Date(Date.now() + 86_400_000).toISOString() }
vi.mock("@/hooks/data", () => ({
  useGroup: () => ({
    group,
    members: [{ id: "m1", groupId: "g1", userId: "owner-1", role: "owner", displayName: "オーナー" }],
    isLoading: false,
    refetch: vi.fn(),
    syncGroups: vi.fn(),
    sealName: async (name: string) => name,
  }),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = (fn: (...args: unknown[]) => unknown) => ({ useMutation: () => ({ mutateAsync: fn }) })
  return {
    trpc: {
      identity: {
        updateGroup: mutation(h.updateGroup),
        regenerateInviteCode: mutation(vi.fn()),
        setInviteEnabled: mutation(vi.fn()),
        deleteGroup: mutation(vi.fn()),
        removeMember: mutation(vi.fn()),
      },
    },
  }
})

import GroupDetailPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"

const ui = () => (
  <ToastProvider>
    <GroupDetailPage />
  </ToastProvider>
)

beforeEach(() => {
  h.updateGroup.mockReset().mockResolvedValue({})
  h.onlineOnly.disabled = false
})
afterEach(() => cleanup())

describe("グループの名前の変更をオフラインで送らない", () => {
  it("名前の入力を開いたあとにオフラインになったら、Enter キーでも updateGroup を呼ばない", () => {
    const { rerender } = render(ui())
    fireEvent.click(screen.getByTestId("group-name"))
    fireEvent.change(screen.getByTestId("group-name-input"), { target: { value: "実家" } })
    h.onlineOnly.disabled = true
    rerender(ui())
    expect(screen.getByTestId("group-name-save")).toBeDisabled()
    fireEvent.keyDown(screen.getByTestId("group-name-input"), { key: "Enter" })
    expect(h.updateGroup).not.toHaveBeenCalled()
  })

  it("オンラインなら Enter キーで保存できる（対照）", async () => {
    render(ui())
    fireEvent.click(screen.getByTestId("group-name"))
    fireEvent.change(screen.getByTestId("group-name-input"), { target: { value: "実家" } })
    fireEvent.keyDown(screen.getByTestId("group-name-input"), { key: "Enter" })
    // 保存が済むと編集欄が閉じる
    await waitFor(() => expect(screen.queryByTestId("group-name-input")).toBeNull())
    expect(h.updateGroup).toHaveBeenCalledTimes(1)
  })
})
