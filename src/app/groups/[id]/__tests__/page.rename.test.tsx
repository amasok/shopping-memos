import type { ReactNode } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TEXT_LIMITS } from "@/shared/schemas/limits"

/** グループの名前の編集（#388） */
const h = vi.hoisted(() => ({ updateGroup: vi.fn(), name: "家族" }))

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
  useGroup: () => ({
    // 一覧の取り直しや鍵の更新と同じく、描くたびに新しいオブジェクトにする
    group: { id: "g1", name: h.name, inviteCode: "ABCDEFGH", inviteEnabled: true, inviteCodeExpiresAt: "2100-01-01T00:00:00Z" },
    members: [{ id: "m1", groupId: "g1", userId: "owner", role: "owner", user: { name: "母", email: "" } }],
    isLoading: false, refetch: vi.fn(), syncGroups: vi.fn(), syncNow: vi.fn(), sealName: async (name: string) => name,
  }),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = { useMutation: () => ({ mutateAsync: vi.fn() }) }
  return {
    trpc: {
      identity: {
        updateGroup: { useMutation: () => ({ mutateAsync: h.updateGroup }) },
        regenerateInviteCode: mutation, setInviteEnabled: mutation, deleteGroup: mutation, removeMember: mutation,
      },
    },
  }
})

import GroupDetailPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"

const page = () => <ToastProvider><GroupDetailPage /></ToastProvider>
const input = () => screen.getByTestId("group-name-input")
const type = (value: string) => fireEvent.change(input(), { target: { value } })
const save = () => act(async () => screen.getByTestId("group-name-save").click())

beforeEach(() => {
  h.name = "家族"
  h.updateGroup.mockReset().mockResolvedValue({})
})
afterEach(cleanup)

describe("グループの名前の編集（#388）", () => {
  it("編集中に一覧の取り直しが入っても、ほかの人が名前を変えても、入力は戻らない", () => {
    const { rerender } = render(page())
    fireEvent.click(screen.getByTestId("group-name"))
    type("実家")
    rerender(page())
    expect(input()).toHaveValue("実家")
    h.name = "家"
    rerender(page())
    expect(input()).toHaveValue("実家")
    // やめると、今の名前に戻る
    fireEvent.keyDown(input(), { key: "Escape" })
    expect(screen.getByTestId("group-name")).toHaveTextContent("家")
    fireEvent.click(screen.getByTestId("group-name"))
    expect(input()).toHaveValue("家")
  })

  it("上限を超える名前は送らず、欄に理由を出す。直すと消えて送れる", async () => {
    render(page())
    fireEvent.click(screen.getByTestId("group-name"))
    expect(input()).toHaveAttribute("maxlength", String(TEXT_LIMITS.groupName))
    type("あ".repeat(TEXT_LIMITS.groupName + 1))
    await save()
    expect(h.updateGroup).not.toHaveBeenCalled()
    expect(screen.getByTestId("field-error")).toHaveTextContent(`グループ名は ${TEXT_LIMITS.groupName} 文字までです`)
    expect(input()).toHaveAttribute("aria-invalid", "true")

    type("あ".repeat(TEXT_LIMITS.groupName))
    expect(screen.queryByTestId("field-error")).toBeNull()
    await save()
    expect(h.updateGroup).toHaveBeenCalledWith({ id: "g1", name: "あ".repeat(TEXT_LIMITS.groupName) })
  })
})
