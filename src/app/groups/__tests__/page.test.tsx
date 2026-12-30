import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * グループの一覧の書き込みの失敗（#259。openspec の ui-feedback）。
 * tRPC の mutation をモックして失敗させ、トーストとシートが残ることを確かめる
 */
const h = vi.hoisted(() => ({
  createGroup: vi.fn(),
  refetch: vi.fn(),
  isGroupsLoading: false,
  scannerMounted: vi.fn(),
  scannerUnmounted: vi.fn(),
}))
vi.mock("@/components/features/groups/GroupQrScanner", async () => {
  const { useEffect } = await import("react")
  return {
    GroupQrScanner: ({ onJoined, onClose }: { onJoined: (name: string) => void; onClose: () => void }) => {
      useEffect(() => {
        h.scannerMounted()
        return () => void h.scannerUnmounted()
      }, [])
      const join = () => {
        onJoined("家族")
        onClose()
      }
      return <button onClick={join}>読み取りの部品</button>
    },
  }
})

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
  useGroups: () => ({ groups: [], isLoading: h.isGroupsLoading, refetch: h.refetch }),
  useCreateGroup: () => h.createGroup,
}))
vi.mock("@/components/features/groups/GroupEncryptionSetup", () => ({
  GroupEncryptionSetup: ({ groupId, onPrepared }: { groupId?: string; onPrepared: () => void }) => (
    // type を書かないボタン。form の中にあれば、押すと作成が送られる
    <button onClick={onPrepared} data-group-id={groupId}>
      グループの暗号化の準備をする
    </button>
  ),
}))

import GroupsPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"
import { IdentityNotReadyError } from "@/modules/e2ee/application/client/groupInvites"
import { GroupCreationWaitError } from "@/modules/e2ee/application/client/newGroup"

function GroupsPageForRerender() {
  return (
    <ToastProvider>
      <GroupsPage />
    </ToastProvider>
  )
}

function renderPage() {
  return render(<GroupsPageForRerender />)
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

describe("QR コードの読み取り（#300）", () => {
  beforeEach(() => {
    h.isGroupsLoading = false
    h.scannerMounted.mockReset()
    h.scannerUnmounted.mockReset()
  })
  const openScanner = async () => {
    const view = renderPage()
    fireEvent.click(screen.getByTestId("group-join-button"))
    fireEvent.click(await screen.findByTestId("group-qr-scan-button"))
    await screen.findByText("読み取りの部品")
    return view
  }

  it("参加の後の同期で一覧が読み込み中になっても、作り直さない（カメラをまた開かない）", async () => {
    const { rerender } = await openScanner()
    h.isGroupsLoading = true
    rerender(<GroupsPageForRerender />)
    h.isGroupsLoading = false
    rerender(<GroupsPageForRerender />)
    expect(h.scannerMounted).toHaveBeenCalledTimes(1)
    expect(h.scannerUnmounted).not.toHaveBeenCalled()
  })

  it("参加したら、シートを閉じて知らせる", async () => {
    await openScanner()
    fireEvent.click(screen.getByText("読み取りの部品"))
    expect(await screen.findByText("「家族」に参加しました")).toBeInTheDocument()
    expect(h.scannerUnmounted).toHaveBeenCalled()
  })

  it("シートを閉じると、閉じる動きを待たずに外す（カメラを止める）", async () => {
    await openScanner()
    fireEvent.click(screen.getByTestId("bottom-sheet-close"))
    expect(h.scannerUnmounted).toHaveBeenCalled()
  })
})

describe("参加のシート（#438）", () => {
  it("8 文字のコードの入り口はなく、QR コードの読み取りとメールの招待の案内だけを出す", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-join-button"))
    const sheet = await screen.findByRole("dialog", { name: "グループに参加" })
    expect(within(sheet).getByRole("button", { name: "QR コードを読み取る" })).toBeVisible()
    expect(sheet).toHaveTextContent("メールで招待されたときは")
    expect(sheet).not.toHaveTextContent("招待コード")
    expect(within(sheet).queryByRole("textbox")).toBeNull()
  })
})

describe("まだグループを作れないとき（#438）", () => {
  const submit = async () => {
    const view = renderPage()
    fireEvent.click(screen.getByTestId("group-create-button"))
    fireEvent.change(await screen.findByTestId("group-create-name-input"), { target: { value: "わが家" } })
    fireEvent.click(screen.getByTestId("group-create-submit"))
    await screen.findByTestId("group-create-not-ready")
    return view
  }

  it("準備がまだの人は作成のシートで準備してから作れる", async () => {
    h.createGroup.mockReset().mockRejectedValueOnce(new IdentityNotReadyError()).mockResolvedValueOnce(undefined)
    await submit()
    expect(screen.getByRole("alert")).toHaveTextContent("先に、グループの暗号化の準備をしてください")
    expect(screen.queryByTestId("toast")).toBeNull()
    const prepare = screen.getByRole("button", { name: "グループの暗号化の準備をする" })
    expect(prepare).not.toHaveAttribute("data-group-id")

    fireEvent.click(prepare)
    expect(screen.queryByTestId("group-create-not-ready")).toBeNull()
    expect(screen.getByTestId("group-create-name-input")).toHaveValue("わが家")
    // 準備が済んでも、自動では作らない
    expect(h.createGroup).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("group-create-submit"))
    await waitFor(() => expect(screen.queryByTestId("group-create-name-input")).toBeNull())
    expect(h.createGroup.mock.calls).toEqual([["わが家"], ["わが家"]])
  })

  it("個人のデータの移行がまだなら待ってもらう", async () => {
    h.createGroup.mockReset().mockRejectedValue(new GroupCreationWaitError("personalData"))
    await submit()
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
      "個人のデータの暗号化が終わると作れます。少し待ってから、もう一度お試しください",
    ])
    expect(screen.queryByRole("button", { name: "グループの暗号化の準備をする" })).toBeNull()
    expect(screen.getByTestId("group-create-name-input")).toHaveValue("わが家")
    expect(screen.getByTestId("group-create-submit")).toBeEnabled()
  })

  it("途中の同期で一覧が読み込み中になっても、シートと名前は残る", async () => {
    h.createGroup.mockReset().mockRejectedValue(new IdentityNotReadyError())
    const { rerender } = await submit()
    h.isGroupsLoading = true
    rerender(<GroupsPageForRerender />)
    expect(screen.getByTestId("group-create-name-input")).toHaveValue("わが家")
    expect(screen.getByTestId("group-create-not-ready")).toBeInTheDocument()
    h.isGroupsLoading = false
  })

  it("名前を変えるか、シートを閉じると、前の理由は消える", async () => {
    h.createGroup.mockReset().mockRejectedValue(new GroupCreationWaitError("keys"))
    await submit()
    fireEvent.change(screen.getByTestId("group-create-name-input"), { target: { value: "実家" } })
    expect(screen.queryByTestId("group-create-not-ready")).toBeNull()

    fireEvent.click(screen.getByTestId("group-create-submit"))
    await screen.findByTestId("group-create-not-ready")
    fireEvent.click(screen.getByTestId("bottom-sheet-close"))
    fireEvent.click(screen.getByTestId("group-create-button"))
    expect(await screen.findByTestId("group-create-name-input")).toHaveValue("実家")
    expect(screen.queryByTestId("group-create-not-ready")).toBeNull()
  })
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

  it("上限を超える名前では作らず、欄に理由を出す（#388）", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("group-create-button"))
    const input = await screen.findByTestId("group-create-name-input")
    fireEvent.change(input, { target: { value: "あ".repeat(51) } })
    fireEvent.click(screen.getByTestId("group-create-submit"))
    // 作ろうとして失敗した知らせではなく、欄の理由だけが出る
    expect((await screen.findAllByRole("alert")).map((alert) => alert.textContent)).toEqual(["グループ名は 50 文字までです"])
    expect(input).toHaveAccessibleDescription("グループ名は 50 文字までです")
    fireEvent.change(input, { target: { value: "家族" } })
    expect(screen.queryByRole("alert")).toBeNull()
  })
})

describe("オフラインのときのグループの作成と参加（#62 O9 の D6）", () => {
  afterEach(() => {
    onlineOnly.disabled = false
  })

  it("オフラインではグループの作成と参加が押せず、オンラインのときに使えますが出る", () => {
    onlineOnly.disabled = true
    renderPage()
    const create = screen.getByTestId("group-create-button")
    const join = screen.getByTestId("group-join-button")
    expect(create).toBeDisabled()
    expect(join).toBeDisabled()
    const hint = screen.getByTestId("online-only-hint")
    expect(hint).toHaveTextContent("オンラインのときに使えます")
    expect(create).toHaveAttribute("aria-describedby", hint.id)
    expect(join).toHaveAttribute("aria-describedby", hint.id)
  })

  it("オンラインに戻るとグループの作成が押せる", () => {
    onlineOnly.disabled = true
    const { rerender } = renderPage()
    expect(screen.getByTestId("group-create-button")).toBeDisabled()
    onlineOnly.disabled = false
    rerender(<GroupsPageForRerender />)
    expect(screen.getByTestId("group-create-button")).not.toBeDisabled()
    expect(screen.queryByTestId("online-only-hint")).toBeNull()
  })

  it("シートを開いたあとにオフラインになると作成を送れない", () => {
    const { rerender } = renderPage()
    fireEvent.click(screen.getByTestId("group-create-button"))
    fireEvent.change(screen.getByTestId("group-create-name-input"), { target: { value: "家族" } })
    onlineOnly.disabled = true
    rerender(<GroupsPageForRerender />)
    expect(screen.getByTestId("group-create-submit")).toBeDisabled()
  })
})
