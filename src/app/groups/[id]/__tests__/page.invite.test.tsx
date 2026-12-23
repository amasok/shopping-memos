import type { ReactNode } from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** グループの詳細で、平文のグループは 8 文字のコード、暗号化したグループはメールと QR コードで招待する（#300 の 2.6） */
const h = vi.hoisted(() => ({ userId: "owner-1", isEncrypted: true }))
const group = {
  id: "g1", name: "家族", inviteCode: "ABCDEFGH", inviteEnabled: false,
  inviteCodeExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
}

vi.mock("@/hooks/useOnlineOnly", () => ({ useOnlineOnly: () => ({ disabled: false, hint: null }) }))
vi.mock("@/components/features/groups/GroupEncryptionSetup", () => ({ GroupEncryptionSetup: () => null }))
vi.mock("@/components/features/groups/EncryptedInvites", () => ({ EncryptedInvites: () => <p>暗号化したグループの招待</p> }))
vi.mock("@/components/features/groups/JoinRequests", () => ({ JoinRequests: () => <p>承認待ち</p> }))
vi.mock("@/components/features/sync/ConnectionBanner", () => ({ ConnectionBanner: () => null }))
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "g1" }), useRouter: () => ({ push: vi.fn() }) }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: h.userId } }) }))
vi.mock("@/hooks/data", () => ({
  useGroup: () => ({
    group,
    members: [
      { id: "m1", groupId: "g1", userId: "owner-1", role: "owner", displayName: "オーナー" },
      { id: "m2", groupId: "g1", userId: "member-1", role: "member", displayName: "メンバー" },
    ],
    isLoading: false, refetch: vi.fn(), syncGroups: vi.fn(), syncNow: vi.fn(), sealName: vi.fn(),
    isEncrypted: h.isEncrypted,
  }),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = { useMutation: () => ({ mutateAsync: vi.fn() }) }
  return {
    trpc: {
      identity: {
        updateGroup: mutation, regenerateInviteCode: mutation, setInviteEnabled: mutation, deleteGroup: mutation,
        removeMember: mutation,
      },
    },
  }
})

import GroupDetailPage from "../page"

beforeEach(() => {
  h.userId = "owner-1"
  h.isEncrypted = true
})
afterEach(cleanup)

describe("グループの招待の画面", () => {
  it("暗号化したグループのオーナーには、コードを出さず、メールと QR コードの招待を出し、閉じるとすぐ外す", async () => {
    // 前のコードを止めていても招待できる
    render(<GroupDetailPage />)
    expect(screen.queryByTestId("group-invite-code")).toBeNull()
    expect(screen.getByText("承認待ち")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("group-invite-button"))
    expect(await screen.findByText("暗号化したグループの招待")).toBeInTheDocument()
    expect(screen.queryByText("ABCDEFGH")).toBeNull()
    fireEvent.click(screen.getByTestId("bottom-sheet-close"))
    expect(screen.queryByText("暗号化したグループの招待")).toBeNull()
  })

  it("暗号化したグループのメンバーには、招待も承認も出さない", () => {
    h.userId = "member-1"
    render(<GroupDetailPage />)
    expect(screen.queryByText("承認待ち")).toBeNull()
    expect(screen.queryByTestId("group-invite-button")).toBeNull()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    expect(screen.queryByTestId("group-menu-invite")).toBeNull()
    expect(screen.getByTestId("group-menu-leave")).toBeInTheDocument()
  })

  it("平文のグループは今までどおりコードを出す", () => {
    h.isEncrypted = false
    render(<GroupDetailPage />)
    expect(screen.getByTestId("group-invite-code")).toHaveTextContent("ABCDEFGH")
    expect(screen.getByTestId("group-invite-button")).toBeDisabled()
  })
})
