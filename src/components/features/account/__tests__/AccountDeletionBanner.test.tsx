import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { renderWithQuery, serverError } from "@/components/features/groups/__tests__/inviteTestkit"
import { SESSION_USER_CHANGED } from "@/shared/schemas/e2ee"

/** 上の知らせと取り消し（#360）。状態は AccountDeletionProvider が持つので、合わせて確かめる */
const h = vi.hoisted(() => ({
  auth: {} as { user: { id: string } | null; status: string; refresh: () => Promise<void> },
  sync: { sessionExpired: false },
  isOffline: false,
  showToast: vi.fn(),
  status: vi.fn(),
  cancel: vi.fn(),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => h.auth }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => h.sync }))
vi.mock("@/hooks/useConnectivity", () => ({ useConnectivity: () => ({ isOffline: h.isOffline }) }))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showToast: h.showToast }) }))
vi.mock("@/infrastructure/trpc/client", () => {
  const client = {
    accountDeletion: {
      status: { query: () => h.status() },
      cancel: { mutate: (input: unknown) => h.cancel(input) },
      request: { mutate: vi.fn() },
    },
  }
  return { trpc: { useUtils: () => ({ client }) } }
})

import { AccountDeletionProvider } from "@/contexts/AccountDeletionContext"
import { AccountDeletionBanner } from "../AccountDeletionBanner"

const DAY = 86_400_000
const pending = () => ({ executeAfter: new Date(Date.now() + 7 * DAY) })
const ui = (count = 1) => (
  <AccountDeletionProvider>
    {Array.from({ length: count }, (_, i) => (
      <AccountDeletionBanner key={i} />
    ))}
  </AccountDeletionProvider>
)
const banner = () => screen.queryByTestId("account-deletion-banner")

beforeEach(() => {
  h.auth = { user: { id: "u1" }, status: "authenticated", refresh: vi.fn(async () => {}) }
  h.sync.sessionExpired = false
  h.isOffline = false
  h.showToast.mockReset()
  h.status.mockReset().mockImplementation(async () => pending())
  h.cancel.mockReset().mockResolvedValue({ cancelled: true })
})
afterEach(cleanup)

describe("上の知らせ", () => {
  it("申し込みがあれば日付と「取り消す」を出し、閉じるボタンは置かない", async () => {
    renderWithQuery(ui())
    await waitFor(() => expect(banner()).toHaveTextContent(/\d+月\d+日 以降にアカウントが消えます。心当たりがなければ/))
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["取り消す"])
  })

  it("期限を過ぎた申し込みは、まもなく消えると出す", async () => {
    h.status.mockResolvedValue({ executeAfter: new Date(Date.now() - 1000) })
    renderWithQuery(ui())
    await waitFor(() => expect(banner()).toHaveTextContent("アカウントは、まもなく消えます"))
  })

  it("申し込みがなければ出さない", async () => {
    h.status.mockResolvedValue(null)
    renderWithQuery(ui())
    await waitFor(() => expect(h.status).toHaveBeenCalled())
    expect(banner()).toBeNull()
  })

  it.each([
    ["ゲスト", () => Object.assign(h.auth, { user: null, status: "unauthenticated" })],
    ["端末に残った利用者でのオフライン", () => Object.assign(h.auth, { status: "offline" })],
    ["オフライン", () => (h.isOffline = true)],
    ["セッション切れ", () => (h.sync.sessionExpired = true)],
  ])("%s では尋ねず、出さない", async (_label, arrange) => {
    arrange()
    renderWithQuery(ui())
    await act(async () => {})
    expect(h.status).not.toHaveBeenCalled()
    expect(banner()).toBeNull()
  })

  it("出した後にオフラインになると隠し、押しても送れない状態を残さない", async () => {
    const view = renderWithQuery(ui())
    await waitFor(() => expect(banner()).not.toBeNull())
    h.isOffline = true
    view.rerender(ui())
    expect(banner()).toBeNull()
  })

  it("利用者が替わったら、前の人の申し込みを出さない", async () => {
    const view = renderWithQuery(ui())
    await waitFor(() => expect(banner()).not.toBeNull())
    h.status.mockResolvedValue(null)
    h.auth = { ...h.auth, user: { id: "u2" } }
    view.rerender(ui())
    expect(banner()).toBeNull()
    await waitFor(() => expect(h.status).toHaveBeenCalledTimes(2))
    expect(banner()).toBeNull()
  })

  it("Provider の外では何も出さない", () => {
    render(<AccountDeletionBanner />)
    expect(banner()).toBeNull()
  })
})

describe("取り消し", () => {
  // Scenario: 別の端末でも取り消せる（申し込んだ端末かどうかに関わらず、状態を読んで出す）
  it("押すと今の利用者の分を取り消し、知らせが消えて、取り消したと出る", async () => {
    renderWithQuery(ui())
    const button = await screen.findByTestId("account-deletion-cancel")
    h.status.mockResolvedValue(null)
    fireEvent.click(button)
    await waitFor(() => expect(banner()).toBeNull())
    expect(h.cancel).toHaveBeenCalledWith({ expectedUserId: "u1" })
    expect(h.showToast).toHaveBeenCalledWith({ message: "退会を取り消しました" })
  })

  it("続けて押しても、別の場所の知らせから押しても、1 回だけ送る", async () => {
    let finish: (value: unknown) => void = () => {}
    h.cancel.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
    renderWithQuery(ui(2))
    const buttons = await screen.findAllByTestId("account-deletion-cancel")
    act(() => {
      buttons[0].click()
      buttons[0].click()
      buttons[1].click()
    })
    for (const button of buttons) expect(button).toBeDisabled()
    await act(async () => finish({ cancelled: true }))
    expect(h.cancel).toHaveBeenCalledTimes(1)
  })

  it("失敗したら知らせを残して、そこに失敗と出し、もう一度押せる", async () => {
    h.cancel.mockRejectedValueOnce(new Error("Failed to fetch"))
    renderWithQuery(ui())
    fireEvent.click(await screen.findByTestId("account-deletion-cancel"))
    expect(await screen.findByRole("alert")).toHaveTextContent("取り消せませんでした。もう一度お試しください")
    expect(h.showToast).not.toHaveBeenCalled()
    h.status.mockResolvedValue(null)
    await waitFor(() => expect(screen.getByTestId("account-deletion-cancel")).toBeEnabled())
    fireEvent.click(screen.getByTestId("account-deletion-cancel"))
    await waitFor(() => expect(banner()).toBeNull())
  })

  it("別のタブで利用者が替わっていたら、取り消さずに画面の利用者を読み直す", async () => {
    h.cancel.mockRejectedValue(serverError(SESSION_USER_CHANGED, "UNAUTHORIZED"))
    renderWithQuery(ui())
    fireEvent.click(await screen.findByTestId("account-deletion-cancel"))
    await waitFor(() => expect(h.auth.refresh).toHaveBeenCalled())
    expect(h.showToast).not.toHaveBeenCalled()
  })
})
