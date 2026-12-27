// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { flushPromises } from "@/test/settle"
import { withRecipientAllowlist } from "../email/allowlist"
import { createUserNotifier } from "../userNotifier"

/** 本人への通知（#61 A5・#299）。認証の hooks を通した確かめは passkey.db.test.ts */
const NOW = new Date("2026-12-22T03:00:00.000Z")

describe("本人への通知", () => {
  const sendOtp = vi.fn(async () => {})
  const sendNotice = vi.fn(async () => {})
  const otpEvents = { recordPasskeyNotified: vi.fn(async () => {}), checkAlert: vi.fn() }
  let log: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    otpEvents.recordPasskeyNotified.mockResolvedValue(undefined)
    otpEvents.checkAlert.mockResolvedValue({ alert: false, sentLast24h: 1 })
    log = vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => log.mockRestore())

  const notifier = (runInBackground?: (task: Promise<unknown>) => void) =>
    createUserNotifier({ emailSender: { sendOtp, sendNotice }, otpEvents: otpEvents as never, runInBackground, now: () => NOW })

  it("宛先を引いて、送信数に数えてから送る", async () => {
    await notifier().notifyUser("通知", async () => "a@example.com", { kind: "e2ee-recovery-replaced" })
    expect(otpEvents.recordPasskeyNotified).toHaveBeenCalledWith("a@example.com", NOW)
    expect(sendNotice).toHaveBeenCalledExactlyOnceWith({ to: "a@example.com", notice: { kind: "e2ee-recovery-replaced" } })
  })

  it("宛先がなければ送らず、数えない", async () => {
    await notifier().notifyUser("通知", async () => null, { kind: "e2ee-passkey-added" })
    expect(sendNotice).not.toHaveBeenCalled()
    expect(otpEvents.recordPasskeyNotified).not.toHaveBeenCalled()
  })

  it("送信数の記録に失敗しても送る。DB のエラーの値はログに出さない", async () => {
    otpEvents.recordPasskeyNotified.mockRejectedValue(
      Object.assign(new Error("Failed query: insert params: a@example.com"), { params: ["a@example.com"] })
    )
    await notifier().notifyUser("通知", async () => "a@example.com", { kind: "e2ee-passkey-removed" })
    expect(sendNotice).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls.flat().map(String).join()).not.toContain("a@example.com")
  })

  it("宛先を引けない・送れないときは、投げずにログに出す", async () => {
    await notifier().notifyUser("通知", async () => Promise.reject(new Error("db")), { kind: "e2ee-passkey-added" })
    sendNotice.mockRejectedValueOnce(new Error("send failed"))
    await notifier().notifyUser("通知", async () => "a@example.com", { kind: "e2ee-passkey-added" })
    expect(log).toHaveBeenCalledTimes(2)
  })

  it("ログイン以外のコードは、通知と同じように数えてから送る。失敗しても投げず、宛先とコードをログに出さない（#462）", async () => {
    const code = { otp: "123456", type: "change-email" } as const
    await notifier().sendCode("コード", "a@example.com", code)
    expect(otpEvents.recordPasskeyNotified).toHaveBeenCalledExactlyOnceWith("a@example.com", NOW)
    expect(sendOtp).toHaveBeenCalledExactlyOnceWith({ to: "a@example.com", ...code })

    otpEvents.recordPasskeyNotified.mockRejectedValueOnce(
      Object.assign(new Error("Failed query: insert params: a@example.com"), { params: ["a@example.com"] })
    )
    sendOtp.mockRejectedValueOnce(new Error("Failed query: params: a@example.com,123456"))
    await notifier().sendCode("コード", "a@example.com", code)
    expect(sendOtp).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledTimes(2)
    expect(log.mock.calls.flat().map(String).join()).not.toMatch(/a@example\.com|123456/)
  })

  it("Preview の許可リストにない宛先でも、呼ぶ側には送ったのと同じに見える（#462）", async () => {
    const emailSender = withRecipientAllowlist({ sendOtp, sendNotice }, new Set(["a@example.com"]), () => {})
    const { sendCode } = createUserNotifier({ emailSender, otpEvents: otpEvents as never, now: () => NOW })
    const code = { otp: "123456", type: "change-email" } as const
    const results = [await sendCode("コード", "a@example.com", code), await sendCode("コード", "b@example.com", code)]
    expect(results).toEqual([undefined, undefined])
    expect(sendOtp.mock.calls).toEqual([[{ to: "a@example.com", ...code }]])
    expect(log).not.toHaveBeenCalled()
  })

  it("runInBackground があれば、送り終わるのを待たない", async () => {
    let release = () => {}
    sendNotice.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
    const tasks: Promise<unknown>[] = []
    await notifier((task) => tasks.push(task)).notifyUser("通知", async () => "a@example.com", { kind: "e2ee-passkey-added" })
    expect(tasks).toHaveLength(1)
    await vi.waitFor(() => expect(sendNotice).toHaveBeenCalled())
    release()
    await tasks[0]
  })

  it("何人かへの通知は、1 人 1 通ずつ順に送り、1 人に送れなくても次へ進む（#360）", async () => {
    let sending = 0
    sendNotice.mockImplementation(async () => {
      expect(++sending).toBe(1)
      // 待たずに次を送る実装なら、この間に次が始まる
      await flushPromises()
      sending--
    })
    const notice = { kind: "e2ee-reset-cancelled" } as const
    const missing = async () => null
    const broken = async () => Promise.reject(new Error("db"))
    await notifier().notifyUsers("通知", [async () => "a@example.com", broken, missing, async () => "b@example.com"], notice)
    expect(sendNotice.mock.calls).toEqual([[{ to: "a@example.com", notice }], [{ to: "b@example.com", notice }]])
    expect(otpEvents.recordPasskeyNotified).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledTimes(1)
    sendNotice.mockReset()
  })
})
