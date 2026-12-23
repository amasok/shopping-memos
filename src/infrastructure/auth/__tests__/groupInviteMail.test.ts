// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: {} }))

import { createGroupInviteMailer, sendGroupInviteMail, type GroupInviteMailerDeps } from "../groupInviteMail"

const input = { inviterId: "u1", to: "jiro@example.com", ip: "203.0.113.5" }

describe("グループの招待のメール（#300）", () => {
  const guardGroupInvite = vi.fn<GroupInviteMailerDeps["otpEvents"]["guardGroupInvite"]>()
  const sendNotice = vi.fn()
  const checkSendVolume = vi.fn()
  const wait = vi.fn()
  const error = vi.spyOn(console, "error")
  const mailer = () =>
    createGroupInviteMailer({
      otpEvents: { guardGroupInvite },
      emailSender: { sendNotice },
      findInviter: async () => ({ name: "太郎", email: "Taro@Example.com" }),
      checkSendVolume,
      appUrl: "https://app.example",
      wait,
    })

  beforeEach(() => {
    vi.resetAllMocks()
    guardGroupInvite.mockResolvedValue("send")
    error.mockImplementation(() => {})
  })
  afterEach(() => vi.useRealTimers())

  it("上限を確かめてから、表示名とアプリの URL だけを渡して送り、送信数を確かめる", async () => {
    expect(await mailer()(input)).toBe("sent")
    expect(guardGroupInvite).toHaveBeenCalledWith({ inviter: "taro@example.com", recipient: input.to, ip: input.ip })
    expect(sendNotice).toHaveBeenCalledWith({
      to: input.to,
      notice: { kind: "group-invite", inviterName: "太郎", appUrl: "https://app.example" },
    })
    expect(guardGroupInvite.mock.invocationCallOrder[0]).toBeLessThan(sendNotice.mock.invocationCallOrder[0])
    expect(checkSendVolume).toHaveBeenCalledTimes(1)
  })

  it("宛先の上限では送らずに、送ったときと同じ応答を、同じ下限の時間で返す", async () => {
    const sent = await mailer()(input)
    guardGroupInvite.mockResolvedValue("silent")
    sendNotice.mockClear()
    expect(await mailer()(input)).toBe(sent)
    expect(sendNotice).not.toHaveBeenCalled()
    expect(wait.mock.calls).toEqual([[1000], [1000]])
  })

  it("ほかの上限では送らずに、今は送れないと返す", async () => {
    guardGroupInvite.mockResolvedValue("unavailable")
    expect(await mailer()(input)).toBe("unavailable")
    expect(sendNotice).not.toHaveBeenCalled()
  })

  it("送信の設定が欠けていても投げず、送れなかったと返す", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "")
    vi.stubEnv("OTP_EVENT_HMAC_KEY", "")
    try {
      expect(await sendGroupInviteMail(input)).toBe("failed")
    } finally {
      vi.unstubAllEnvs()
    }
    expect(JSON.stringify(error.mock.calls)).not.toContain(input.to)
  })

  it("送信に失敗しても投げず、アドレスをログに出さない", async () => {
    sendNotice.mockRejectedValue(new Error(`rejected: ${input.to}`))
    expect(await mailer()(input)).toBe("failed")
    expect(error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(error.mock.calls)).not.toContain(input.to)
  })
})
