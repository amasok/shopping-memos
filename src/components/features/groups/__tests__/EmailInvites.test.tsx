import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { click, polyfillDialog, server, type } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { setDeviceTimeZone } from "@/test/timeZone"
import { renderWithQuery, serverError } from "./inviteTestkit"

/** メールの招待の入力と一覧（#300 の 2.6） */
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
  }
})

import { EmailInvites } from "../EmailInvites"

const { invite, list, cancel } = server.api.groupInvites
const row = (id: string, email: string) => ({ id, email, expiresAt: new Date("2026-12-30T10:05:00+09:00") })
const show = (props = {}) => renderWithQuery(<EmailInvites groupId={GROUP} userId="user-1" {...props} />)
const result = () => screen.getByTestId("email-invite-result")

beforeAll(polyfillDialog)
beforeEach(() => {
  list.mockReset().mockResolvedValue([])
  invite.mockReset().mockResolvedValue({ id: "i1", expiresAt: new Date(), mail: "sent" })
  cancel.mockReset().mockResolvedValue(undefined as never)
})
afterEach(cleanup)

describe("EmailInvites", () => {
  it("期限は、端末の時刻帯によらず日本時間で出す", async () => {
    setDeviceTimeZone()
    list.mockResolvedValue([row("i1", "jiro@example.com")])
    show()
    expect(await screen.findByText("2026年12月30日 10:05まで有効")).toBeInTheDocument()
  })

  it("正規化したアドレスで招待し、一覧に出して欄を空にする", async () => {
    show()
    type("email-invite-input", " Jiro@Example.com ")
    list.mockResolvedValue([row("i1", "jiro@example.com")])
    await click("email-invite-submit")
    expect(invite).toHaveBeenCalledWith({ groupId: GROUP, email: "jiro@example.com" })
    expect(await screen.findByText("jiro@example.com")).toBeInTheDocument()
    expect(result()).toHaveTextContent("招待のメールを送りました")
    expect(screen.getByTestId("email-invite-input")).toHaveValue("")
  })

  it.each([
    ["unavailable", "今はメールを送れません。招待は届いているので、アプリを開いてもらってください"],
    ["failed", "送れませんでした"],
  ] as const)("メールの結果が %s でも招待は残り、もう一度送れる", async (mail, text) => {
    invite.mockResolvedValue({ id: "i1", expiresAt: new Date(), mail })
    show()
    type("email-invite-input", "jiro@example.com")
    list.mockResolvedValue([row("i1", "jiro@example.com")])
    await click("email-invite-submit")
    expect(result()).toHaveTextContent(text)
    invite.mockResolvedValue({ id: "i1", expiresAt: new Date(), mail: "sent" })
    await click("email-invite-resend")
    expect(invite).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(result()).toHaveTextContent("招待のメールを送りました"))
  })

  it("もう一度送る相手がすでに参加していたら、一覧が空になっても理由を出す", async () => {
    list.mockResolvedValue([{ id: "i1", email: "jiro@example.com", expiresAt: new Date() }] as never)
    show()
    await screen.findByTestId("email-invite-item")
    invite.mockImplementation((async () => {
      list.mockResolvedValue([])
      throw serverError("E2EE_GROUP_ALREADY_MEMBER")
    }) as never)
    await click("email-invite-resend")
    await waitFor(() => expect(screen.queryByTestId("email-invite-item")).toBeNull())
    expect(screen.getByRole("alert")).toHaveTextContent("すでにメンバーです")
  })

  it("形の違うアドレスは送らない", async () => {
    show()
    type("email-invite-input", "jiro")
    await click("email-invite-submit")
    expect(screen.getByRole("alert")).toHaveTextContent("メールアドレスの形式が正しくありません")
    expect(invite).not.toHaveBeenCalled()
  })

  it.each([
    [serverError("E2EE_GROUP_ALREADY_MEMBER"), "すでにメンバーです"],
    [serverError("E2EE_GROUP_INVITE_LIMIT"), "招待は 20 件までです"],
    [serverError("x", "TOO_MANY_REQUESTS"), "しばらく時間をおいてからお試しください"],
    [new Error("secret detail"), "通信できませんでした"],
  ])("断られたら理由を出し、入力を残す（%s）", async (error, text) => {
    invite.mockRejectedValue(error)
    show()
    type("email-invite-input", "jiro@example.com")
    await click("email-invite-submit")
    expect(screen.getByRole("alert")).toHaveTextContent(text)
    expect(screen.getByTestId("email-invite-input")).toHaveValue("jiro@example.com")
  })

  it("取り消すときは確かめてから送る", async () => {
    list.mockResolvedValue([row("i1", "jiro@example.com")])
    show()
    await click("email-invite-cancel")
    expect(cancel).not.toHaveBeenCalled()
    list.mockResolvedValue([])
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "取り消す" })))
    expect(cancel).toHaveBeenCalledWith({ groupId: GROUP, inviteId: "i1" })
    await waitFor(() => expect(screen.queryByTestId("email-invite-item")).toBeNull())
  })

  it("オフラインの間は読まず、送れない", () => {
    show({ disabled: true })
    type("email-invite-input", "jiro@example.com")
    expect(screen.getByTestId("email-invite-submit")).toBeDisabled()
    expect(list).not.toHaveBeenCalled()
  })
})
