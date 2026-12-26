// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: {} }))

import { createDormantNoticeMailer } from "../dormantNoticeMail"

const TO = "taro@example.com"
const DATE = new Date("2027-07-01T00:00:00Z")

describe("期限で消す前の知らせのメール（#299 の段階 6）", () => {
  const sendNotice = vi.fn()
  const recordSent = vi.fn()
  const checkSendVolume = vi.fn()
  const error = vi.spyOn(console, "error")
  const mailer = (allowlist?: Set<string>) =>
    createDormantNoticeMailer({ emailSender: { sendNotice }, allowlist, recordSent, checkSendVolume })

  beforeEach(() => {
    vi.resetAllMocks()
    error.mockImplementation(() => {})
  })

  it("消す日を渡して送る", async () => {
    await mailer().send(TO, DATE)
    await mailer(new Set([TO])).send(TO, DATE)
    expect(sendNotice.mock.calls).toEqual(Array(2).fill([{ to: TO, notice: { kind: "dormant-purge", purgeAfter: DATE } }]))
  })

  it("送れなければ投げる（送ったことにして消さない）", async () => {
    sendNotice.mockRejectedValue(new Error("HTTP 500"))
    await expect(mailer().send(TO, DATE)).rejects.toThrow("HTTP 500")
  })

  it("許可リストにない宛先は、送ったように見せずに投げる。文に宛先を入れない", async () => {
    const result = mailer(new Set(["other@example.com"])).send(TO, DATE)
    await expect(result).rejects.toThrow(/許可リスト/)
    await expect(result).rejects.not.toThrow(TO)
    expect(sendNotice).not.toHaveBeenCalled()
  })

  it("送信数の記録に失敗しても投げず、ログに宛先を出さない", async () => {
    await mailer().countSent(TO)
    expect(recordSent).toHaveBeenCalledWith(TO)
    expect(checkSendVolume).toHaveBeenCalledTimes(1)
    recordSent.mockRejectedValue(Object.assign(new Error(`Failed query: ${TO}`), { params: [TO] }))
    await expect(mailer().countSent(TO)).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(error.mock.calls)).not.toContain(TO)
  })
})
