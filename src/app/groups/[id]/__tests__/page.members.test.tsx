import type { ReactNode } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** グループの詳細のメンバーの削除（#388）。メンバーは、サーバーの返す形（名前は user の中）にする */
const h = vi.hoisted(() => ({ removeMember: vi.fn(), members: [] as unknown[] }))
const member = (userId: string, name: string, role = "member") => ({
  id: `m-${userId}`, groupId: "g1", userId, role, user: { id: userId, name, email: `${userId}@example.com` },
})
const group = {
  id: "g1", name: "家族", inviteCode: "ABCDEFGH", inviteEnabled: true,
  inviteCodeExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
}

vi.mock("@/hooks/useOnlineOnly", () => ({ useOnlineOnly: () => ({ disabled: false, hint: null }) }))
vi.mock("@/components/features/groups/GroupEncryptionSetup", () => ({ GroupEncryptionSetup: () => null }))
vi.mock("@/components/features/groups/GroupDepartureNotice", () => ({ GroupDepartureNotice: () => null }))
vi.mock("@/components/features/groups/GroupReadiness", () => ({ GroupReadiness: () => null }))
vi.mock("@/components/features/sync/ConnectionBanner", () => ({ ConnectionBanner: () => null }))
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "g1" }), useRouter: () => ({ push: vi.fn() }) }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "owner" } }) }))
vi.mock("@/hooks/data", () => ({
  useGroup: () => ({ group, members: h.members, isLoading: false, refetch: vi.fn(), syncGroups: vi.fn(), syncNow: vi.fn(), sealName: vi.fn() }),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = { useMutation: () => ({ mutateAsync: vi.fn() }) }
  return {
    trpc: {
      identity: {
        updateGroup: mutation, regenerateInviteCode: mutation, setInviteEnabled: mutation, deleteGroup: mutation,
        removeMember: { useMutation: () => ({ mutateAsync: h.removeMember }) },
      },
    },
  }
})

import GroupDetailPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"

const page = () => <ToastProvider><GroupDetailPage /></ToastProvider>
const question = (name: string) => `${name}さんをグループから削除しますか？`
const press = (times: number) =>
  act(async () => {
    for (let i = 0; i < times; i++) screen.getByTestId("group-remove-member-confirm").click()
  })

beforeEach(() => {
  h.removeMember.mockReset().mockResolvedValue({})
  h.members = [member("owner", "母", "owner"), member("taro", "太郎"), member("hana", "花子")]
})
afterEach(cleanup)

describe("メンバーの削除の確認（#388）", () => {
  it("外す人の名前を出す。閉じる動きの間も名前が消えない", () => {
    render(page())
    fireEvent.click(screen.getAllByTestId("group-member-remove")[0])
    expect(screen.getByText(question("太郎"))).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }))
    expect(screen.getByText(question("太郎"))).toBeInTheDocument()
  })

  it("確認を開いた後にメンバーの一覧が変わっても、名前を出した人だけを外す", async () => {
    const { rerender } = render(page())
    fireEvent.click(screen.getAllByTestId("group-member-remove")[0])
    h.members = [member("owner", "母", "owner"), member("hana", "花子"), member("taro", "太郎")]
    rerender(page())
    expect(screen.getByText(question("太郎"))).toBeInTheDocument()
    await press(1)
    expect(h.removeMember.mock.calls).toEqual([[{ groupId: "g1", userId: "taro" }]])
  })

  it("連打しても 1 回だけ外す。続けて別の人も外せる", async () => {
    render(page())
    fireEvent.click(screen.getAllByTestId("group-member-remove")[0])
    await press(3)
    // 確認が閉じる動きの間
    await press(1)
    expect(h.removeMember.mock.calls).toEqual([[{ groupId: "g1", userId: "taro" }]])

    fireEvent.click(screen.getAllByTestId("group-member-remove")[1])
    expect(screen.getByText(question("花子"))).toBeInTheDocument()
    await press(1)
    await waitFor(() => expect(h.removeMember).toHaveBeenLastCalledWith({ groupId: "g1", userId: "hana" }))
    expect(h.removeMember).toHaveBeenCalledTimes(2)
  })
})
