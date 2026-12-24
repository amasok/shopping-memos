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
  syncNow: vi.fn(async () => {}),
  updateGroup: vi.fn(),
  sealName: vi.fn(async (name: string) => name),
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
vi.mock("@/components/features/groups/GroupDepartureNotice", () => ({
  GroupDepartureNotice: ({ groupId, userId, disabled }: { groupId: string; userId: string; disabled: boolean }) => (
    <p>{`退会の知らせ ${groupId} ${userId} ${disabled ? "尋ねない" : "尋ねる"}`}</p>
  ),
}))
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
    sealName: h.sealName,
    syncNow: h.syncNow,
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
import { GroupKeyWaitingError } from "@/modules/e2ee/application/client/groupKeyring"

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

describe("グループの詳細の書き込みの失敗（#259）", () => {
  it("グループの名前の変更に失敗すると編集のまま", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-name"))
    fireEvent.change(screen.getByTestId("group-name-input"), { target: { value: "実家" } })
    fireEvent.click(screen.getByTestId("group-name-save"))

    expect(await screen.findByRole("alert")).toHaveTextContent("保存できませんでした。もう一度お試しください")
    expect(screen.getByTestId("group-name-input")).toHaveValue("実家")
    expect(h.updateGroup).toHaveBeenCalledWith({ id: "g1", name: "実家" })
  })

  it("鍵待ちのグループの名前は、平文を送らずに編集のまま知らせる（#300）", async () => {
    h.sealName.mockRejectedValueOnce(new GroupKeyWaitingError())
    renderPage()
    fireEvent.click(screen.getByTestId("group-name"))
    fireEvent.change(screen.getByTestId("group-name-input"), { target: { value: "実家" } })
    fireEvent.click(screen.getByTestId("group-name-save"))

    expect(await screen.findByRole("alert")).toHaveTextContent(new GroupKeyWaitingError().message)
    expect(screen.getByTestId("group-name-input")).toHaveValue("実家")
    expect(h.updateGroup).not.toHaveBeenCalled()
  })

  it("招待コードの再発行に失敗すると知らせが出る", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-invite-regenerate"))

    expect(await screen.findByRole("alert")).toHaveTextContent("招待コードを再発行できませんでした。もう一度お試しください")
    await waitFor(() => expect(screen.getByTestId("group-invite-regenerate")).not.toBeDisabled())
  })

  it("招待の受け付けの切り替えに失敗すると知らせが出る", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-invite-toggle"))

    expect(await screen.findByRole("alert")).toHaveTextContent("招待の設定を変更できませんでした。もう一度お試しください")
    expect(h.setInviteEnabled).toHaveBeenCalledWith({ groupId: "g1", enabled: false })
    expect(screen.getByTestId("group-invite-toggle")).toHaveAttribute("aria-checked", "true")
  })

  it("メンバーの削除に失敗すると確認は開いたまま", async () => {
    renderPage()
    fireEvent.click(screen.getByLabelText("メンバーを削除"))
    fireEvent.click(await screen.findByTestId("group-remove-member-confirm"))

    expect(await screen.findByRole("alert")).toHaveTextContent("メンバーを削除できませんでした。もう一度お試しください")
    expect(screen.getByTestId("group-remove-member-confirm")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId("group-remove-member-confirm")).not.toBeDisabled())
  })

  it("退出に失敗するとグループの詳細に残る", async () => {
    h.userId = "member-1"
    renderPage()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    fireEvent.click(screen.getByTestId("group-menu-leave"))
    fireEvent.click(await screen.findByTestId("group-leave-confirm"))

    expect(await screen.findByRole("alert")).toHaveTextContent("退出できませんでした。もう一度お試しください")
    expect(h.push).not.toHaveBeenCalled()
    expect(screen.getByTestId("group-leave-confirm")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId("group-leave-confirm")).not.toBeDisabled())
  })

  it("グループの削除に失敗するとグループの詳細に残る", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    fireEvent.click(screen.getByTestId("group-menu-delete"))
    fireEvent.click(await screen.findByTestId("group-delete-confirm"))

    expect(await screen.findByRole("alert")).toHaveTextContent("削除できませんでした。もう一度お試しください")
    expect(h.push).not.toHaveBeenCalled()
    expect(screen.getByTestId("group-delete-confirm")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId("group-delete-confirm")).not.toBeDisabled())
  })
})

describe("暗号化したグループの操作（#300 の 2.5）", () => {
  const refusal = (code: string, message: string) => Object.assign(new Error(message), { data: { code } })
  const saveName = () => {
    fireEvent.click(screen.getByTestId("group-name"))
    fireEvent.change(screen.getByTestId("group-name-input"), { target: { value: "実家" } })
    fireEvent.click(screen.getByTestId("group-name-save"))
  }

  it("名前が古い鍵や平文だと断られたら、同期してから 1 回だけ包み直して送る", async () => {
    h.syncNow.mockClear()
    h.sealName.mockResolvedValueOnce("old").mockResolvedValueOnce("new")
    h.updateGroup.mockRejectedValueOnce(refusal("CONFLICT", "KEY_OUTDATED")).mockResolvedValueOnce({})
    renderPage()
    saveName()
    await waitFor(() => expect(screen.queryByTestId("group-name-input")).toBeNull())
    expect(h.updateGroup.mock.calls.map(([input]) => input.name)).toEqual(["old", "new"])
    expect(h.syncNow).toHaveBeenCalledTimes(1)
  })

  it("包み直しても断られたら、繰り返さずに知らせる", async () => {
    h.updateGroup.mockImplementation(() => Promise.reject(refusal("CONFLICT", "KEY_OUTDATED")))
    renderPage()
    saveName()
    expect(await screen.findByRole("alert")).toHaveTextContent("保存できませんでした")
    expect(h.updateGroup).toHaveBeenCalledTimes(2)
  })

  // Scenario: 鍵待ちのオーナーがグループを消すときは、失うものを確かめる
  it("鍵待ちのオーナーが消すときは、失うものを示し、もう一度確かめてから消す", async () => {
    h.deleteGroup.mockRejectedValueOnce(refusal("PRECONDITION_FAILED", "E2EE_GROUP_DELETE_LOSES_DATA")).mockResolvedValueOnce({})
    renderPage()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    fireEvent.click(screen.getByTestId("group-menu-delete"))
    fireEvent.click(await screen.findByTestId("group-delete-confirm"))

    expect(await screen.findByTestId("group-delete-loses-data")).toHaveTextContent("先に鍵を渡し直してもらってください")
    expect(h.push).not.toHaveBeenCalled()
    expect(h.deleteGroup.mock.calls).toEqual([[{ id: "g1" }]])
    await waitFor(() => expect(screen.getByTestId("group-delete-confirm")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("group-delete-confirm"))
    await waitFor(() => expect(h.push).toHaveBeenCalledWith("/groups"))
    expect(h.deleteGroup).toHaveBeenLastCalledWith({ id: "g1", confirmDataLoss: true })
  })

  it("鍵待ちのオーナーが削除を連打しても、同じ場所はキャンセルになり、失うことの承知までは進まない（#388）", async () => {
    h.deleteGroup.mockImplementation(() => Promise.reject(refusal("PRECONDITION_FAILED", "E2EE_GROUP_DELETE_LOSES_DATA")))
    renderPage()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    fireEvent.click(screen.getByTestId("group-menu-delete"))
    const confirm = await screen.findByTestId("group-delete-confirm")
    // 確定のボタンは、いつもシートの一番下の右端にある
    const samePlace = () => screen.getByText("キャンセル").parentElement!.lastElementChild as HTMLButtonElement
    expect(samePlace()).toBe(confirm)
    fireEvent.click(samePlace())
    await screen.findByTestId("group-delete-loses-data")
    await waitFor(() => expect(samePlace()).not.toBeDisabled())
    fireEvent.click(samePlace())
    fireEvent.click(samePlace())
    // 押したまま、または Enter の押し続けで、前のボタンに届いても走らない
    fireEvent.click(confirm)
    await waitFor(() => expect(screen.queryByTestId("group-delete-loses-data")).toBeNull())
    expect(h.deleteGroup.mock.calls).toEqual([[{ id: "g1" }]])
  })

  it("失うものの確認を閉じたら、次に開いたときは確かめ直す", async () => {
    h.deleteGroup.mockImplementation(() => Promise.reject(refusal("PRECONDITION_FAILED", "E2EE_GROUP_DELETE_LOSES_DATA")))
    renderPage()
    const open = () => {
      fireEvent.click(screen.getByTestId("group-menu-button"))
      fireEvent.click(screen.getByTestId("group-menu-delete"))
    }
    open()
    fireEvent.click(await screen.findByTestId("group-delete-confirm"))
    await screen.findByTestId("group-delete-loses-data")
    await waitFor(() => expect(screen.getByText("キャンセル")).not.toBeDisabled())
    fireEvent.click(screen.getByText("キャンセル"))
    open()
    fireEvent.click(await screen.findByTestId("group-delete-confirm"))
    await waitFor(() => expect(h.deleteGroup).toHaveBeenCalledTimes(2))
    expect(h.deleteGroup).toHaveBeenLastCalledWith({ id: "g1" })
  })

  it("鍵を持つ最後の人は抜けられず、先に鍵を渡すよう案内する", async () => {
    h.removeMember.mockImplementation(() => Promise.reject(refusal("PRECONDITION_FAILED", "E2EE_GROUP_LAST_KEY_HOLDER")))
    h.userId = "member-1"
    renderPage()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    fireEvent.click(screen.getByTestId("group-menu-leave"))
    fireEvent.click(await screen.findByTestId("group-leave-confirm"))
    expect(await screen.findByRole("alert")).toHaveTextContent("先に、ほかのメンバーに鍵を渡してください")
    // 知らせだけで終わらず、渡し方の案内を開く
    expect(await screen.findByTestId("group-key-handover")).toHaveTextContent("「鍵を渡してもらう」を押してもらう")
    expect(h.push).not.toHaveBeenCalled()
  })
})

describe("グループの詳細のヘッダーと招待コード（#295）", () => {
  it("グループの詳細のヘッダーも下の画面の形にそろう", () => {
    const { container } = renderPage()
    const header = container.querySelector("header")!
    expect(header).toHaveClass("bg-[var(--theme-bar)]")
    expect(header.className).toMatch(/pt-\[env\(safe-area-inset-top\)\]/)
    expect(header.className).not.toMatch(/(^|\s)border-b(\s|$)/)
    const back = screen.getByRole("button", { name: "戻る" })
    expect(back).toHaveClass("h-11", "w-11")
    expect(back.className).toMatch(/active:/)
  })

  it("グループの名前を押すと今までどおり名前の入力に変わる", () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-name"))
    expect(screen.getByTestId("group-name-input")).toHaveValue("家族")
  })

  it("招待コードは選べる", () => {
    renderPage()
    expect(screen.getByTestId("group-invite-code")).toHaveClass("selectable")
  })
})

describe("オフラインのときのグループの詳細の操作（#62 O9 の D6）", () => {
  const ui = () => (
    <ToastProvider>
      <GroupDetailPage />
    </ToastProvider>
  )

  afterEach(() => {
    onlineOnly.disabled = false
  })

  it("開いたあとにオフラインになると、名前の変更・メンバーの削除・削除・招待の切り替え・再発行が押せない", () => {
    const { rerender } = renderPage()
    expect(screen.getByTestId("group-name")).not.toBeDisabled()
    onlineOnly.disabled = true
    rerender(ui())
    const hint = screen.getByTestId("online-only-hint")
    expect(hint).toHaveTextContent("オンラインのときに使えます")
    for (const id of ["group-name", "group-member-remove", "group-invite-toggle", "group-invite-regenerate"]) {
      expect(screen.getByTestId(id)).toBeDisabled()
      expect(screen.getByTestId(id)).toHaveAttribute("aria-describedby", hint.id)
    }
    fireEvent.click(screen.getByTestId("group-menu-button"))
    expect(screen.getByTestId("group-menu-delete")).toBeDisabled()
  })

  it("メンバーの画面にも退会の知らせを置き、オフラインでは尋ねない（#360）", () => {
    h.userId = "member-1"
    const { rerender } = renderPage()
    expect(screen.getByText("退会の知らせ g1 member-1 尋ねる")).toBeInTheDocument()
    onlineOnly.disabled = true
    rerender(ui())
    expect(screen.getByText("退会の知らせ g1 member-1 尋ねない")).toBeInTheDocument()
  })

  it("メンバーはオフラインで退出が押せない", () => {
    h.userId = "member-1"
    onlineOnly.disabled = true
    renderPage()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    expect(screen.getByTestId("group-menu-leave")).toBeDisabled()
  })

  it("確認を開いたあとにオフラインになると、削除を確かめられない", async () => {
    const { rerender } = renderPage()
    fireEvent.click(screen.getByTestId("group-menu-button"))
    fireEvent.click(screen.getByTestId("group-menu-delete"))
    expect(await screen.findByTestId("group-delete-confirm")).not.toBeDisabled()
    onlineOnly.disabled = true
    rerender(ui())
    expect(screen.getByTestId("group-delete-confirm")).toBeDisabled()
  })

  it("名前の入力を開いたあとにオフラインになると、保存が押せない", () => {
    const { rerender } = renderPage()
    fireEvent.click(screen.getByTestId("group-name"))
    onlineOnly.disabled = true
    rerender(ui())
    expect(screen.getByTestId("group-name-save")).toBeDisabled()
  })
})
