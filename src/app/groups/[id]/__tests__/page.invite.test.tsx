import type { ReactNode } from "react"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** グループの詳細で、平文のグループは 8 文字のコード、暗号化したグループはメールと QR コードで招待する（#300 の 2.6） */
const h = vi.hoisted(() => ({
  userId: "owner-1", isEncrypted: true, isChecking: false, keyStatus: "held" as "none" | "held" | "waiting", deleteGroup: vi.fn(),
}))
const group = {
  id: "g1", name: "家族", inviteCode: "ABCDEFGH", inviteEnabled: false,
  inviteCodeExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
}

vi.mock("@/hooks/useOnlineOnly", () => ({ useOnlineOnly: () => ({ disabled: false, hint: null }) }))
vi.mock("@/components/features/groups/GroupEncryptionSetup", () => ({ GroupEncryptionSetup: () => null }))
vi.mock("@/components/features/groups/EncryptedInvites", () => ({ EncryptedInvites: () => <p>暗号化したグループの招待</p> }))
vi.mock("@/components/features/groups/JoinRequests", () => ({ JoinRequests: () => <p>承認待ち</p> }))
vi.mock("@/components/features/groups/GroupReadiness", () => ({
  GroupReadiness: ({ members }: { members: { name: string }[] }) => <p>準備の表示 {members.map((m) => m.name).join()}</p>,
}))
vi.mock("@/components/features/groups/GroupKeyWaiting", () => ({
  GROUP_KEY_WAITING_ID: "waiting-heading",
  GroupKeyWaiting: () => <h2 id="waiting-heading" tabIndex={-1}>鍵待ちの表示</h2>,
}))
vi.mock("@/components/features/groups/GroupKeyHandover", () => ({
  GroupKeyHandover: ({ isRequired }: { isRequired?: boolean }) => <p>渡し方の案内 {String(isRequired)}</p>,
}))
vi.mock("@/components/features/sync/ConnectionBanner", () => ({ ConnectionBanner: () => null }))
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "g1" }), useRouter: () => ({ push: vi.fn() }) }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: h.userId } }) }))
vi.mock("@/hooks/data", () => ({
  useGroup: () => ({
    group,
    members: [
      { id: "m1", groupId: "g1", userId: "owner-1", role: "owner", userName: "オーナー" },
      { id: "m2", groupId: "g1", userId: "member-1", role: "member", userName: "メンバー" },
    ],
    isLoading: false, refetch: vi.fn(), syncGroups: vi.fn(), syncNow: vi.fn(), sealName: vi.fn(),
    isEncrypted: h.isEncrypted, isCheckingEncryption: h.isChecking, keyStatus: h.keyStatus,
  }),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = { useMutation: () => ({ mutateAsync: vi.fn() }) }
  return {
    trpc: {
      identity: {
        updateGroup: mutation, regenerateInviteCode: mutation, setInviteEnabled: mutation,
        deleteGroup: { useMutation: () => ({ mutateAsync: h.deleteGroup }) },
        removeMember: mutation,
      },
    },
  }
})

import GroupDetailPage from "../page"

beforeEach(() => {
  h.userId = "owner-1"
  h.isEncrypted = true
  h.isChecking = false
  h.keyStatus = "held"
  h.deleteGroup.mockReset()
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

  it("暗号化したグループのメンバーには、招待を出さない。鍵の渡し直しは承認できるので、承認待ちは出す", () => {
    h.userId = "member-1"
    render(<GroupDetailPage />)
    expect(screen.getByText("承認待ち")).toBeInTheDocument()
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
    expect(screen.getByText("準備の表示 オーナー,メンバー")).toBeInTheDocument()
    expect(screen.queryByText("鍵待ちの表示")).toBeNull()
    expect(screen.queryByText("承認待ち")).toBeNull()
  })

  it("どちらのグループか分かるまでは、使えないコードも、招待も、準備の表示も出さない", () => {
    h.isEncrypted = false
    h.isChecking = true
    render(<GroupDetailPage />)
    expect(screen.queryByText("ABCDEFGH")).toBeNull()
    expect(screen.queryByTestId("group-invite-button")).toBeNull()
    expect(screen.queryByText(/準備の表示/)).toBeNull()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    expect(screen.queryByTestId("group-menu-invite")).toBeNull()
  })
})

describe("鍵の渡し直しの入口（2.7）", () => {
  it("鍵を持つメンバーは、メニューから渡し方の案内を開ける", async () => {
    h.userId = "member-1"
    render(<GroupDetailPage />)
    fireEvent.click(screen.getByTestId("group-menu-button"))
    fireEvent.click(screen.getByTestId("group-menu-handover"))
    expect(await screen.findByText("渡し方の案内 false")).toBeInTheDocument()
  })

  it.each(["waiting", "none"] as const)("鍵を持たない（%s）なら、渡す操作は出さない", (keyStatus) => {
    h.keyStatus = keyStatus
    render(<GroupDetailPage />)
    fireEvent.click(screen.getByTestId("group-menu-button"))
    expect(screen.queryByTestId("group-menu-handover")).toBeNull()
  })

  it("鍵待ちのオーナーは、失うものの確認から「鍵を渡してもらう」に進める", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    h.keyStatus = "waiting"
    h.deleteGroup.mockRejectedValue(new Error("E2EE_GROUP_DELETE_LOSES_DATA"))
    render(<GroupDetailPage />)
    fireEvent.click(screen.getByTestId("group-menu-button"))
    fireEvent.click(screen.getByTestId("group-menu-delete"))
    fireEvent.click(await screen.findByTestId("group-delete-confirm"))
    const ask = await screen.findByTestId("group-delete-ask-key")
    await waitFor(() => expect(ask).toBeEnabled())
    fireEvent.click(ask)
    expect(screen.getByText("鍵待ちの表示")).toHaveFocus()
    expect(h.deleteGroup).toHaveBeenCalledTimes(1)
  })
})
