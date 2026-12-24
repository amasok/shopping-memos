import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * グループの詳細の書き込みの失敗（#259。openspec の ui-feedback）。
 * tRPC の mutation をモックして失敗させ、トーストと、編集欄・確認・画面が残ることを確かめる
 */
const h = vi.hoisted(() => ({
  userId: "owner-1",
  push: vi.fn(),
  refetch: vi.fn(),
  syncGroups: vi.fn(),
  updateGroup: vi.fn(),
  regenerateInviteCode: vi.fn(),
  setInviteEnabled: vi.fn(),
  deleteGroup: vi.fn(),
  removeMember: vi.fn(),
  // 本物の useGroup（tRPC のクエリ）と同じく、描画のたびに同じオブジェクトを返す
  group: {
    id: "g1",
    name: "家族",
    inviteCode: "ABCDEF",
    inviteEnabled: true,
    inviteCodeExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  },
}))

// オフラインの知らせは ConnectionBanner.test.tsx で確かめる（#62 O9）
// オフラインのときの無効化（#62 O9 の D6）。判定は useConnectivity.test.ts で確かめる
const onlineOnly = vi.hoisted(() => ({ disabled: false }))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: onlineOnly.disabled, hint: onlineOnly.disabled ? "オンラインのときに使えます" : null }),
}))
vi.mock("@/components/features/groups/GroupEncryptionSetup", () => ({ GroupEncryptionSetup: () => null }))
vi.mock("@/components/features/groups/GroupDepartureNotice", () => ({ GroupDepartureNotice: () => null }))
vi.mock("@/components/features/groups/GroupReadiness", () => ({ GroupReadiness: () => null }))
vi.mock("@/components/features/sync/ConnectionBanner", () => ({ ConnectionBanner: () => null }))
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "g1" }),
  useRouter: () => ({ push: h.push }),
}))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: h.userId } }) }))
vi.mock("@/hooks/data", () => ({
  useGroup: () => ({
    group: h.group,
    members: [
      { id: "m1", groupId: "g1", userId: "owner-1", role: "owner", displayName: "オーナー" },
      { id: "m2", groupId: "g1", userId: "member-1", role: "member", displayName: "メンバー" },
    ],
    isLoading: false,
    refetch: h.refetch,
    syncGroups: h.syncGroups,
    sealName: async (name: string) => name,
  }),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = (fn: (...args: unknown[]) => unknown) => ({ useMutation: () => ({ mutateAsync: fn }) })
  return {
  trpc: {
    identity: {
      updateGroup: mutation(h.updateGroup),
      regenerateInviteCode: mutation(h.regenerateInviteCode),
      setInviteEnabled: mutation(h.setInviteEnabled),
      deleteGroup: mutation(h.deleteGroup),
      removeMember: mutation(h.removeMember),
    },
  },
  }
})

import GroupDetailPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"

function renderPage() {
  return render(
    <ToastProvider>
      <GroupDetailPage />
    </ToastProvider>
  )
}

const fail = () => Promise.reject(new Error("internal detail"))

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  h.userId = "owner-1"
  for (const fn of [h.push, h.refetch, h.syncGroups]) fn.mockReset()
  for (const fn of [h.updateGroup, h.regenerateInviteCode, h.setInviteEnabled, h.deleteGroup, h.removeMember]) {
    fn.mockReset().mockImplementation(fail)
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("グループの詳細の書き込みの失敗 (attack)", () => {
  it("メンバーの削除に失敗したあと押し直して成功すると確認が閉じる", async () => {
    h.removeMember.mockReset().mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce(undefined)
    renderPage()
    fireEvent.click(screen.getByLabelText("メンバーを削除"))
    fireEvent.click(await screen.findByTestId("group-remove-member-confirm"))
    await screen.findByRole("alert")
    await waitFor(() => expect(screen.getByTestId("group-remove-member-confirm")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("group-remove-member-confirm"))
    await waitFor(() => expect(screen.queryByTestId("group-remove-member-confirm")).toBeNull())
  })

  it("全部の操作で、オフラインの文言が出てサーバーのメッセージは出ない", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    for (const fn of [h.updateGroup, h.regenerateInviteCode, h.setInviteEnabled, h.deleteGroup, h.removeMember]) {
      fn.mockReset().mockRejectedValue(new Error("SECRET-DETAIL"))
    }
    renderPage()
    const expectOffline = async (phrase: string) => {
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(`オフラインのため${phrase}。通信できるところでもう一度お試しください`))
      expect(document.body.textContent).not.toContain("SECRET-DETAIL")
    }
    fireEvent.click(screen.getByTestId("group-name"))
    fireEvent.change(screen.getByTestId("group-name-input"), { target: { value: "実家" } })
    fireEvent.click(screen.getByTestId("group-name-save"))
    await expectOffline("保存できませんでした")

    fireEvent.click(screen.getByTestId("group-invite-regenerate"))
    await expectOffline("招待コードを再発行できませんでした")

    fireEvent.click(screen.getByTestId("group-invite-toggle"))
    await expectOffline("招待の設定を変更できませんでした")

    fireEvent.click(screen.getByLabelText("メンバーを削除"))
    fireEvent.click(await screen.findByTestId("group-remove-member-confirm"))
    await expectOffline("メンバーを削除できませんでした")
  })

  it("退出・削除に失敗したあと、押し直せて 2 回目は成功する", async () => {
    h.deleteGroup.mockReset().mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce(undefined)
    renderPage()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    fireEvent.click(screen.getByTestId("group-menu-delete"))
    fireEvent.click(await screen.findByTestId("group-delete-confirm"))
    await screen.findByRole("alert")
    await waitFor(() => expect(screen.getByTestId("group-delete-confirm")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("group-delete-confirm"))
    await waitFor(() => expect(h.push).toHaveBeenCalledWith("/groups"))
  })

  it("再発行を押し続けても処理中は二重に呼ばれない", async () => {
    let reject!: (e: Error) => void
    h.regenerateInviteCode.mockReset().mockImplementation(() => new Promise((_, rj) => { reject = rj }))
    renderPage()
    const btn = screen.getByTestId("group-invite-regenerate")
    fireEvent.click(btn)
    fireEvent.click(btn)
    expect(h.regenerateInviteCode).toHaveBeenCalledTimes(1)
    reject(new Error("x"))
    await screen.findByRole("alert")
  })
})
