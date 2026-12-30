import type { ReactNode } from "react"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** グループの詳細で、暗号化したグループはメールと QR コードで招待し、平文のグループには招待を出さない（#300 の 2.6・#438） */
const h = vi.hoisted(() => ({
  userId: "owner-1", isEncrypted: true, isChecking: false, keyStatus: "held" as "none" | "held" | "waiting", deleteGroup: vi.fn(),
  removeMember: vi.fn(), isAlone: false, isOffline: false,
}))
// 前の版のサーバーや端末に残っている、招待のコードの値も入れておく（画面に出さない）
const group = { id: "g1", name: "家族", inviteCode: "ABCDEFGH", inviteEnabled: true }

vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: h.isOffline, hint: h.isOffline ? "オンラインのときに使えます" : null }),
}))
vi.mock("@/components/features/groups/GroupEncryptionSetup", () => ({ GroupEncryptionSetup: () => null }))
vi.mock("@/components/features/groups/GroupDepartureNotice", () => ({ GroupDepartureNotice: () => null }))
vi.mock("@/components/features/groups/EncryptedInvites", () => ({
  EncryptedInvites: ({ disabled }: { disabled: boolean }) => (
    <button type="button" disabled={disabled}>
      暗号化したグループの招待
    </button>
  ),
}))
vi.mock("@/components/features/groups/JoinRequests", () => ({ JoinRequests: () => <p>承認待ち</p> }))
vi.mock("@/components/features/groups/GroupAgents", () => ({
  GroupAgents: ({ members }: { members: { name: string }[] }) => <p>エージェントの設定 {members.map((m) => m.name).join()}</p>,
  GroupAgentsLeaveNotice: () => <p>商品が残る知らせ</p>,
}))
vi.mock("@/components/features/groups/GroupReadiness", () => ({
  GroupReadiness: ({ members }: { members: { name: string }[] }) => <p>準備の表示 {members.map((m) => m.name).join()}</p>,
}))
vi.mock("@/components/features/groups/GroupKeyWaiting", () => ({
  GROUP_KEY_WAITING_ID: "waiting-heading",
  GroupKeyWaiting: () => <h2 id="waiting-heading" tabIndex={-1}>鍵待ちの表示</h2>,
}))
vi.mock("@/components/features/groups/GroupKeyHandover", () => ({
  GroupKeyHandover: ({ isRequired, isOwner }: { isRequired?: boolean; isOwner?: boolean }) => (
    <p>
      渡し方の案内 {String(isRequired)} {isOwner ? "オーナー" : "メンバー"}
    </p>
  ),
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
    ].slice(0, h.isAlone ? 1 : 2),
    isLoading: false, refetch: vi.fn(), syncGroups: vi.fn(), syncNow: vi.fn(), sealName: vi.fn(),
    isEncrypted: h.isEncrypted, isCheckingEncryption: h.isChecking, keyStatus: h.keyStatus,
  }),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = { useMutation: () => ({ mutateAsync: vi.fn() }) }
  return {
    trpc: {
      identity: {
        updateGroup: mutation,
        deleteGroup: { useMutation: () => ({ mutateAsync: h.deleteGroup }) },
        removeMember: { useMutation: () => ({ mutateAsync: h.removeMember }) },
      },
    },
  }
})

import GroupDetailPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"
import { serverError } from "@/test/trpcErrors"

beforeEach(() => {
  h.isAlone = false
  h.isOffline = false
  h.removeMember.mockReset()
  h.userId = "owner-1"
  h.isEncrypted = true
  h.isChecking = false
  h.keyStatus = "held"
  h.deleteGroup.mockReset()
})
afterEach(cleanup)

describe("「⋮」のメニューから開いたシート", () => {
  it.each([
    ["招待", "group-menu-invite", "owner-1"],
    ["鍵を渡す", "group-menu-handover", "owner-1"],
    ["削除", "group-menu-delete", "owner-1"],
    ["退出", "group-menu-leave", "member-1"],
  ])("%sのシートを閉じると、フォーカスが「⋮」に戻る", (_label, item, userId) => {
    h.userId = userId
    render(<GroupDetailPage />)
    const menuButton = screen.getByTestId("group-menu-button")
    fireEvent.click(menuButton)
    screen.getByTestId(item).focus()
    fireEvent.click(screen.getByTestId(item))
    expect(screen.getByRole("dialog")).toHaveFocus()
    fireEvent.click(screen.getByTestId("bottom-sheet-close"))
    expect(menuButton).toHaveFocus()
  })
})

describe("外部のエージェントの設定（#428）", () => {
  // Scenario: 抜ける前に商品が残ることを知らせる
  it.each([
    ["退出", "member-1", async () => {
      fireEvent.click(screen.getByTestId("group-menu-button"))
      fireEvent.click(screen.getByTestId("group-menu-leave"))
    }],
    ["メンバーの削除", "owner-1", async () => {
      fireEvent.click(screen.getByRole("button", { name: /メンバー.*削除/ }))
    }],
  ])("暗号化したグループでは設定を出し、%sの確認に、商品が残る知らせを入れる", async (_label, userId, open) => {
    h.userId = userId
    render(<GroupDetailPage />)
    expect(screen.getByText("エージェントの設定 オーナー,メンバー")).toBeInTheDocument()
    await open()
    expect(await screen.findByRole("dialog")).toHaveTextContent("商品が残る知らせ")
  })

  it("平文のグループでは、設定を出さない", () => {
    h.isEncrypted = false
    render(<GroupDetailPage />)
    expect(screen.queryByText(/エージェントの設定/)).toBeNull()
  })
})

describe("グループの招待の画面", () => {
  it("暗号化したグループのオーナーには、コードを出さず、メールと QR コードの招待を出し、閉じるとすぐ外す", async () => {
    render(<GroupDetailPage />)
    expect(screen.queryByText("ABCDEFGH")).toBeNull()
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

  // Scenario: オフラインではグループの詳細のメンバーと招待の操作が押せない
  it("招待のシートを開いたあとにオフラインになると、招待の操作が押せない", async () => {
    const { rerender } = render(<GroupDetailPage />)
    fireEvent.click(screen.getByTestId("group-invite-button"))
    expect(await screen.findByRole("button", { name: "暗号化したグループの招待" })).toBeEnabled()
    h.isOffline = true
    rerender(<GroupDetailPage />)
    expect(screen.getByRole("button", { name: "暗号化したグループの招待" })).toBeDisabled()
  })

  it("平文のグループには招待を出さず、切り替えのための準備の表示は出す（#438）", () => {
    h.isEncrypted = false
    render(<GroupDetailPage />)
    expect(document.body).not.toHaveTextContent("ABCDEFGH")
    expect(document.body).not.toHaveTextContent("招待")
    expect(screen.queryByTestId("group-invite-button")).toBeNull()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    expect(screen.queryByTestId("group-menu-invite")).toBeNull()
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
  it.each([["member-1", "メンバー"], ["owner-1", "オーナー"]])("鍵を持つ人（%s）は、メニューから渡し方の案内を開ける", async (userId, role) => {
    h.userId = userId
    render(<GroupDetailPage />)
    fireEvent.click(screen.getByTestId("group-menu-button"))
    fireEvent.click(screen.getByTestId("group-menu-handover"))
    expect(await screen.findByText(`渡し方の案内 false ${role}`)).toBeInTheDocument()
  })

  it("1 人だけのグループでは、渡す相手がいないので、渡す操作を出さない", () => {
    h.isAlone = true
    render(<GroupDetailPage />)
    fireEvent.click(screen.getByTestId("group-menu-button"))
    expect(screen.queryByTestId("group-menu-handover")).toBeNull()
  })

  it("鍵待ちのオーナーが鍵を持つ最後の人を外そうとしたら、その人から渡してもらうよう案内する", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    h.keyStatus = "waiting"
    h.removeMember.mockRejectedValue(serverError("E2EE_GROUP_LAST_KEY_HOLDER"))
    render(<ToastProvider><GroupDetailPage /></ToastProvider>)
    fireEvent.click(screen.getByLabelText("メンバーを削除"))
    fireEvent.click(await screen.findByTestId("group-remove-member-confirm"))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "鍵を持っているのはメンバーさんだけです。先に、鍵を渡してもらってください"
    )
    expect(screen.getByText("鍵待ちの表示")).toHaveFocus()
    // 鍵がないので、渡し方の案内は開かない
    expect(screen.queryByText(/渡し方の案内/)).toBeNull()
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
    h.deleteGroup.mockRejectedValue(serverError("E2EE_GROUP_DELETE_LOSES_DATA"))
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
