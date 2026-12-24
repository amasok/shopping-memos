import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import { renderWithQuery, serverError } from "@/components/features/groups/__tests__/inviteTestkit"
import { SESSION_NOT_FRESH } from "@/lib/auth/passkey"
import { ACCOUNT_DELETION_ERRORS } from "@/shared/schemas/accountDeletion"
import type { DeletionGroup } from "../GroupChoice"

/** 退会の申し込みの画面（#360） */
const h = vi.hoisted(() => ({
  sync: { sessionExpired: false, pendingCount: 0, sync: vi.fn() },
  isOffline: false,
  names: [] as { id: string; name: string }[],
  status: vi.fn(),
  preview: vi.fn(),
  request: vi.fn(),
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "u1" }, status: "authenticated", refresh: vi.fn(async () => {}) }),
}))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => h.sync }))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }))
vi.mock("@/hooks/useConnectivity", () => ({ useConnectivity: () => ({ isOffline: h.isOffline }) }))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: h.isOffline, hint: h.isOffline ? "オンラインのときに使えます" : null }),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const client = {
    identity: { getGroups: { query: async () => h.names } },
    accountDeletion: {
      status: { query: () => h.status() },
      preview: { query: () => h.preview() },
      request: { mutate: (input: unknown) => h.request(input) },
      cancel: { mutate: vi.fn() },
    },
  }
  return { trpc: { useUtils: () => ({ client }) } }
})

import { AccountDeletionProvider } from "@/contexts/AccountDeletionContext"
import { DeleteAccountForm, PRE_SYNC_TIMEOUT_MS } from "../DeleteAccountForm"

const member = (userId: string, name = userId, holdsKey = true) => ({ userId, name, holdsKey })
const group = (groupId: string, over: Partial<DeletionGroup> = {}): DeletionGroup => ({
  groupId,
  role: "owner",
  isEncrypted: false,
  isLastKeyHolder: false,
  members: [member("m1", "はなこ"), member("m2", "じろう")],
  ...over,
})

const ui = () => (
  <AccountDeletionProvider>
    <DeleteAccountForm userId="u1" />
  </AccountDeletionProvider>
)
async function open(...groups: DeletionGroup[]) {
  h.preview.mockResolvedValue({ groups })
  const view = renderWithQuery(ui())
  await screen.findByTestId("deletion-summary")
  return view
}
const click = (testId: string) => fireEvent.click(screen.getByTestId(testId))
const confirmWord = (value = "退会") =>
  fireEvent.change(screen.getByTestId("deletion-confirmation"), { target: { value } })
const submit = () => act(async () => click("deletion-submit"))

beforeEach(() => {
  h.sync = { sessionExpired: false, pendingCount: 0, sync: vi.fn(async () => {}) }
  h.isOffline = false
  h.names = [
    { id: "g1", name: "わが家" },
    { id: "g2", name: "実家" },
  ]
  h.status.mockReset().mockResolvedValue(null)
  h.preview.mockReset()
  h.request.mockReset().mockImplementation(async () => {
    const executeAfter = new Date("2027-01-07T03:00:00Z")
    h.status.mockResolvedValue({ executeAfter })
    return { executeAfter }
  })
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("申し込み", () => {
  // Scenario: 申し込むと 7 日後の日付が出てメールが届く（メールは DB のテスト）
  it("「退会」と入力するまで押せず、申し込むとサーバーの期限の日付だけが残ってフォームが消える", async () => {
    await open()
    expect(screen.getByTestId("deletion-submit")).toBeDisabled()
    confirmWord("たいかい")
    expect(screen.getByTestId("deletion-submit")).toBeDisabled()
    confirmWord()
    await submit()
    expect(h.request).toHaveBeenCalledWith({ choices: [], confirmedKeyLossGroupIds: [], expectedUserId: "u1" })
    expect(screen.getByTestId("deletion-summary")).toHaveTextContent("申し込みから 7 日後の 1月7日 以降に")
    expect(screen.queryByTestId("deletion-form")).toBeNull()
    expect(screen.getByTestId("deletion-summary")).toHaveFocus()
  })

  it("ほかの端末で申し込み済みなら、フォームを出さない", async () => {
    h.status.mockResolvedValue({ executeAfter: new Date("2027-01-09T03:00:00Z") })
    await open(group("g1"))
    expect(screen.getByTestId("deletion-summary")).toHaveTextContent("1月9日")
    expect(screen.queryByTestId("deletion-form")).toBeNull()
  })

  it("続けて送っても 1 回だけ申し込む", async () => {
    let finish: (value: unknown) => void = () => {}
    h.request.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
    await open()
    confirmWord()
    const form = screen.getByTestId("deletion-form")
    await act(async () => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })
    fireEvent.submit(form)
    expect(h.request).toHaveBeenCalledTimes(1)
    await act(async () => finish({ executeAfter: new Date() }))
  })

  it("オフラインでは押せない", async () => {
    const view = await open()
    confirmWord()
    h.isOffline = true
    view.rerender(ui())
    expect(screen.getByTestId("deletion-submit")).toBeDisabled()
    fireEvent.submit(screen.getByTestId("deletion-form"))
    expect(h.request).not.toHaveBeenCalled()
  })

  // Scenario: 10 分を過ぎたログインでは申し込めない
  it("ログインが古いと断られたら、もう一度ログインする案内を出し、この画面に戻るログインを開く", async () => {
    const assign = vi.fn()
    const original = window.location
    Object.defineProperty(window, "location", { configurable: true, value: { ...original, assign } })
    h.request.mockRejectedValue(serverError(SESSION_NOT_FRESH, "FORBIDDEN"))
    await open()
    confirmWord()
    await submit()
    expect(screen.getByTestId("deletion-reauth")).toHaveTextContent("安全のため、もう一度ログインしてください")
    fireEvent.click(screen.getByRole("button", { name: "ログインし直す" }))
    expect(assign).toHaveBeenCalledWith("/login?reauth=1&callbackUrl=%2Fsettings%2Fdelete-account")
    Object.defineProperty(window, "location", { configurable: true, value: original })
  })

  it("回数の上限で断られたら、その文を出して、フォームを残す", async () => {
    h.request.mockRejectedValue(serverError("x", "TOO_MANY_REQUESTS"))
    await open()
    confirmWord()
    await submit()
    expect(screen.getByRole("alert")).toHaveTextContent("リクエストが多すぎます")
    expect(screen.getByTestId("deletion-submit")).toBeEnabled()
  })
})

describe("申し込みの前の同期", () => {
  it("送っていない変更があれば、同期が終わってから申し込む", async () => {
    let finish: () => void = () => {}
    h.sync.pendingCount = 2
    h.sync.sync = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    await open()
    confirmWord()
    await submit()
    expect(h.sync.sync).toHaveBeenCalledTimes(1)
    expect(h.request).not.toHaveBeenCalled()
    await act(async () => finish())
    expect(h.request).toHaveBeenCalledTimes(1)
  })

  it("同期に失敗しても申し込める", async () => {
    h.sync.pendingCount = 1
    h.sync.sync = vi.fn().mockRejectedValue(new Error("x"))
    await open()
    confirmWord()
    await submit()
    expect(h.request).toHaveBeenCalledTimes(1)
  })

  it("同期が終わらなければ、上限まで待って申し込む", async () => {
    h.sync.pendingCount = 1
    h.sync.sync = vi.fn(() => new Promise(() => {}))
    await open()
    confirmWord()
    vi.useFakeTimers()
    await submit()
    await act(async () => vi.advanceTimersByTimeAsync(PRE_SYNC_TIMEOUT_MS - 1))
    expect(h.request).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(h.request).toHaveBeenCalledTimes(1)
  })

  it("待つ間に画面を離れたら、申し込まない", async () => {
    let finish: () => void = () => {}
    h.sync.pendingCount = 1
    h.sync.sync = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    const view = await open()
    confirmWord()
    await submit()
    view.unmount()
    await act(async () => finish())
    expect(h.request).not.toHaveBeenCalled()
  })
})

describe("オーナーのグループの行き先", () => {
  // Scenario: 選んでいないグループがあると申し込めない
  it("選んでいないグループがあれば送らず、そのグループを示して移る", async () => {
    await open(group("g1"), group("g2"))
    click("deletion-delete-g1")
    confirmWord()
    await submit()
    expect(h.request).not.toHaveBeenCalled()
    expect(screen.getByTestId("deletion-choice-g1")).not.toHaveAttribute("data-invalid")
    expect(screen.getByTestId("deletion-choice-g2")).toHaveTextContent("どうするかを選んでいないグループがあります")
    expect(screen.getByTestId("deletion-transfer-g2")).toHaveFocus()
  })

  it("引き継ぐ相手を選ぶまでは、選び漏れとして扱う", async () => {
    await open(group("g1"))
    click("deletion-transfer-g1")
    confirmWord()
    await submit()
    expect(h.request).not.toHaveBeenCalled()
    click("deletion-successor-g1-m2")
    await submit()
    expect(h.request.mock.calls[0][0].choices).toEqual([{ groupId: "g1", action: "transfer", successorId: "m2" }])
  })

  it("ほかのメンバーが 1 人なら、引き継ぐとその人になる", async () => {
    await open(group("g1", { members: [member("m1")] }))
    click("deletion-transfer-g1")
    confirmWord()
    await submit()
    expect(h.request.mock.calls[0][0].choices).toEqual([{ groupId: "g1", action: "transfer", successorId: "m1" }])
  })

  it("引き継ぐから消すに変えると、相手を送らない", async () => {
    await open(group("g1"))
    click("deletion-transfer-g1")
    click("deletion-successor-g1-m2")
    click("deletion-delete-g1")
    confirmWord()
    await submit()
    expect(h.request.mock.calls[0][0].choices).toEqual([{ groupId: "g1", action: "delete" }])
  })

  it("消すの補足は、平文と暗号化で変わる", async () => {
    await open(group("g1"), group("g2", { isEncrypted: true }))
    click("deletion-delete-g1")
    click("deletion-delete-g2")
    expect(screen.getByTestId("deletion-choice-g1")).toHaveTextContent("メンバーが作ったリスト・商品・タグは、その人の")
    expect(screen.getByTestId("deletion-choice-g2")).toHaveTextContent("鍵を受け取っているメンバーが作った")
  })

  it("自分 1 人のグループは選ばせず、消えるものに名前を出す。参加しているだけのグループも選ばせない", async () => {
    await open(group("g1", { members: [] }), group("g2", { role: "member" }))
    expect(screen.queryByTestId("deletion-choice-g1")).toBeNull()
    expect(screen.queryByTestId("deletion-choice-g2")).toBeNull()
    expect(screen.getByTestId("deletion-removed")).toHaveTextContent("自分 1 人のグループ（わが家）")
  })

  it("鍵を持たないメンバーに鍵待ちの印を付け、名前は文字のまま出す", async () => {
    // 鍵のない端末では、暗号化した名前は解けない
    h.names = [{ id: "g1", name: "e1.g1.AAAA" }]
    await open(group("g1", { members: [member("m1", "<img src=x>"), member("m2", "じろう", false)] }))
    click("deletion-transfer-g1")
    const choice = screen.getByTestId("deletion-choice-g1")
    expect(choice).toHaveTextContent("（読めない値）")
    expect(choice).toHaveTextContent("<img src=x>")
    expect(choice.querySelector("img")).toBeNull()
    expect(screen.getByTestId("deletion-successor-g1-m1").closest("label")).not.toHaveTextContent("鍵待ち")
    expect(screen.getByTestId("deletion-successor-g1-m2").closest("label")).toHaveTextContent("鍵待ち")
  })

  it("選んだ人が抜けていて断られたら、読み直した一覧で選び直させる", async () => {
    await open(group("g1"))
    click("deletion-transfer-g1")
    click("deletion-successor-g1-m2")
    confirmWord()
    h.preview.mockResolvedValue({ groups: [group("g1", { members: [member("m1", "はなこ")] })] })
    h.request.mockRejectedValueOnce(serverError(ACCOUNT_DELETION_ERRORS.successorNotMember, "PRECONDITION_FAILED"))
    await submit()
    await waitFor(() => expect(screen.queryByTestId("deletion-successor-g1-m2")).toBeNull())
    expect(screen.getByTestId("deletion-choice-g1")).toHaveTextContent("選んだ人は、もうメンバーではありません")
    await submit()
    expect(h.request).toHaveBeenCalledTimes(1)
  })
})

describe("鍵を持つ最後の人の確かめ", () => {
  // Scenario: 確かめないと申し込めない
  it("参加しているグループでも、確かめるまで申し込めない", async () => {
    await open(group("g2", { role: "member", isEncrypted: true, isLastKeyHolder: true }))
    confirmWord()
    await submit()
    expect(h.request).not.toHaveBeenCalled()
    expect(screen.getByTestId("deletion-key-loss-g2")).toHaveTextContent("「実家」の鍵を持っているのは、あなただけです")
    expect(screen.getByTestId("deletion-key-loss-confirm-g2")).toHaveFocus()
    click("deletion-key-loss-confirm-g2")
    await submit()
    expect(h.request.mock.calls[0][0].confirmedKeyLossGroupIds).toEqual(["g2"])
  })

  it("オーナーのグループは、引き継ぐときだけ確かめる", async () => {
    await open(group("g1", { isEncrypted: true, isLastKeyHolder: true, members: [member("m1", "はなこ", false)] }))
    expect(screen.queryByTestId("deletion-key-loss-g1")).toBeNull()
    click("deletion-transfer-g1")
    click("deletion-key-loss-confirm-g1")
    click("deletion-delete-g1")
    expect(screen.queryByTestId("deletion-key-loss-g1")).toBeNull()
    confirmWord()
    await submit()
    expect(h.request.mock.calls[0][0].confirmedKeyLossGroupIds).toEqual([])
  })
})

it("グループを読めなければ、申し込みを出さずに、もう一度試せる", async () => {
  h.preview.mockRejectedValueOnce(new Error("Failed to fetch"))
  renderWithQuery(ui())
  const retry = await screen.findByRole("button", { name: "もう一度試す" })
  expect(screen.queryByTestId("deletion-form")).toBeNull()
  h.preview.mockResolvedValue({ groups: [] })
  fireEvent.click(retry)
  expect(await screen.findByTestId("deletion-form")).toBeInTheDocument()
})
