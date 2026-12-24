// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** 利用者の ID での通知（#299）は、どこで失敗しても投げない（本体の処理は済んでいる） */
const m = vi.hoisted(() => ({
  createEmailSender: vi.fn(),
  sendNotice: vi.fn(),
  select: vi.fn(),
  record: vi.fn(),
  after: vi.fn(),
}))
vi.mock("next/server", () => ({ after: m.after }))
vi.mock("@/infrastructure/db/drizzle/client", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: m.select }) }) }) },
}))
vi.mock("@/modules/identity/infrastructure/OtpEventRepository", () => ({
  OtpEventRepository: class {
    recordPasskeyNotified = m.record
    checkAlert = async () => ({ alert: false, sentLast24h: 0 })
  },
}))
vi.mock("../email", () => ({ createEmailSender: m.createEmailSender, resolveEmailConfig: () => ({}) }))
vi.mock("../env", () => ({ resolveAuthEnv: () => ({ otpEventHmacKey: "k" }) }))

const EMAIL = "someone@example.com"
const boom = () => Object.assign(new Error(`Failed query: select params: ${EMAIL}`), { params: [EMAIL], query: "select" })

describe("利用者の ID での通知の失敗", () => {
  let log: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.resetModules()
    vi.resetAllMocks()
    log = vi.spyOn(console, "error").mockImplementation(() => {})
    m.createEmailSender.mockReturnValue({ sendOtp: vi.fn(), sendNotice: m.sendNotice })
    m.select.mockResolvedValue([{ email: EMAIL }])
    // リクエストの外（after が投げる）
    m.after.mockImplementation(() => {
      throw new Error("outside request")
    })
  })
  afterEach(() => log.mockRestore())

  async function notify() {
    const { notifyUserById } = await import("../notifyUserById")
    await expect(notifyUserById("u1", "通知", { kind: "e2ee-recovery-replaced" })).resolves.toBeUndefined()
    // 裏で送る処理（after に渡したもの）が終わるまで待つ
    await Promise.all(m.after.mock.calls.map(([task]) => task))
  }

  it.each([
    ["送信の設定が足りない", () => m.createEmailSender.mockImplementation(() => { throw boom() })],
    ["宛先を読めない", () => m.select.mockRejectedValue(boom())],
    ["送信に失敗する", () => m.sendNotice.mockRejectedValue(boom())],
  ])("%sときも投げない", async (_label, arrange) => {
    arrange()
    await notify()
    expect(log).toHaveBeenCalled()
  })

  it("宛先を読む DB のエラーは、ログに宛先を出さない", async () => {
    m.select.mockRejectedValue(boom())
    await notify()
    expect(log.mock.calls.flat().join("\n")).not.toContain(EMAIL)
  })

  it("送信数の記録に失敗しても、通知は送る", async () => {
    m.record.mockRejectedValue(boom())
    await notify()
    expect(m.sendNotice).toHaveBeenCalledExactlyOnceWith({ to: EMAIL, notice: { kind: "e2ee-recovery-replaced" } })
  })

  it("もういない利用者には、DB を引かずに渡したアドレスへ送り、送れなくても投げず、ログに宛先を出さない（#360）", async () => {
    const { notifyByEmail } = await import("../notifyUserById")
    const notice = { kind: "account-deletion-executed" } as const
    m.sendNotice.mockRejectedValue(boom())
    await expect(notifyByEmail(EMAIL, "通知", notice)).resolves.toBeUndefined()
    await vi.waitFor(() => expect(log).toHaveBeenCalled())
    expect(m.sendNotice).toHaveBeenCalledExactlyOnceWith({ to: EMAIL, notice })
    expect(m.select).not.toHaveBeenCalled()
    expect(log.mock.calls.flat().join("\n")).not.toContain(EMAIL)
  })

  it("何人かへの通知は、1 人の宛先を読めなくても残りに送る（#360）", async () => {
    const { notifyUsersById } = await import("../notifyUserById")
    const notice = { kind: "group-key-loss", executeAfter: new Date() } as const
    m.select.mockRejectedValueOnce(boom())
    await expect(notifyUsersById(["u1", "u2"], "通知", notice)).resolves.toBeUndefined()
    await vi.waitFor(() => expect(m.sendNotice).toHaveBeenCalledExactlyOnceWith({ to: EMAIL, notice }))
    expect(m.select).toHaveBeenCalledTimes(2)
    expect(log.mock.calls.flat().join("\n")).not.toContain(EMAIL)
  })
})
