// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mail = vi.hoisted(() => ({ notifyByEmail: vi.fn(async () => {}), sendCodeByEmail: vi.fn(async () => {}) }))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/notifyUserById", () => mail)
vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: {} }))

import { emailChangeRouter } from "../emailChange"
import { RATE_LIMITED_MESSAGE } from "../../middleware/rateLimit"
import { policies } from "@/infrastructure/rate-limit/policies"
import { EmailChangeError } from "@/modules/identity/domain/errors"
import { DrizzleEmailChangeRepository } from "@/modules/identity/infrastructure/repositories/DrizzleEmailChangeRepository"

/** アドレスの変更の API の、回数の数え方・送り方・応答（#462）。DB を通す確かめは emailChange.router.db.test.ts */
const ME = "user-1"
const NEW = "new@example.com"
const IP = "203.0.113.9"
const ctx = { userId: ME, sessionId: "session-1", sessionCreatedAt: new Date(), clientIp: IP }
const start = (over: object = {}) =>
  emailChangeRouter.createCaller({ ...ctx, ...over }).start({ expectedUserId: ME, newEmail: "New@Example.com" })
const confirm = (over: object = {}) =>
  emailChangeRouter.createCaller({ ...ctx, ...over }).confirm({ expectedUserId: ME, newEmail: NEW, code: "123456" })

/** 数えた順の [上限の名前, キー] と、断る上限 */
let counted: [string, string][]
let exceeded: Set<string>

beforeEach(() => {
  counted = []
  exceeded = new Set()
  mail.notifyByEmail.mockClear()
  mail.sendCodeByEmail.mockClear()
  for (const [name, limiter] of Object.entries(policies)) {
    vi.spyOn(limiter, "check").mockImplementation(async (key) => {
      counted.push([name, key])
      return { ok: !exceeded.has(name), retryAfterSec: 1 }
    })
  }
  vi.spyOn(DrizzleEmailChangeRepository.prototype, "begin").mockImplementation(async (_who, { checkLimits }) =>
    (await checkLimits()) === "send" ? "123456" : null
  )
})
afterEach(() => vi.restoreAllMocks())

describe("始める", () => {
  it("ユーザー・IP・宛先の順に数え、宛先のキーに平文を入れず、正規化したアドレスにコードを送る", async () => {
    expect(await start()).toEqual({ success: true })
    expect(counted).toEqual([
      ["emailChangePerUser", ME],
      ["emailChangePerIp", IP],
      ["emailChangePerRecipient", expect.stringMatching(/^[A-Za-z0-9_-]{43}$/)],
    ])
    expect(mail.sendCodeByEmail).toHaveBeenCalledExactlyOnceWith(NEW, expect.any(String), {
      otp: "123456",
      type: "change-email",
    })
  })

  it.each(["emailChangePerUser", "emailChangePerIp"])("%s を超えたら断り、送らず、宛先の枠も使わない", async (name) => {
    exceeded.add(name)
    await expect(start()).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", message: RATE_LIMITED_MESSAGE })
    expect(mail.sendCodeByEmail).not.toHaveBeenCalled()
    expect(counted.map(([counter]) => counter)).not.toContain("emailChangePerRecipient")
  })

  it("宛先の上限を超えたら送らないが、応答は送ったときと同じ", async () => {
    const sent = await start()
    mail.sendCodeByEmail.mockClear()
    exceeded.add("emailChangePerRecipient")
    expect(await start()).toEqual(sent)
    expect(mail.sendCodeByEmail).not.toHaveBeenCalled()
  })

  it("10 分を過ぎたセッションでは断り、数えも送りもしない", async () => {
    await expect(start({ sessionCreatedAt: new Date(Date.now() - 11 * 60 * 1000) })).rejects.toMatchObject({
      message: "SESSION_NOT_FRESH",
    })
    expect(counted).toEqual([])
    expect(mail.sendCodeByEmail).not.toHaveBeenCalled()
  })
})

describe("確かめて変える", () => {
  it("変えた後に、前のアドレスに知らせる。知らせに新しいアドレスは渡さない", async () => {
    const repository = vi
      .spyOn(DrizzleEmailChangeRepository.prototype, "confirm")
      .mockResolvedValue({ previousEmail: "old@example.com" })
    expect(await confirm()).toEqual({ success: true })
    expect(repository).toHaveBeenCalledExactlyOnceWith(
      { userId: ME, sessionId: "session-1", newEmail: NEW, code: "123456", ip: IP },
      expect.any(Date)
    )
    expect(mail.notifyByEmail).toHaveBeenCalledExactlyOnceWith("old@example.com", expect.any(String), {
      kind: "email-changed",
      changedAt: expect.any(Date),
    })
    expect(JSON.stringify(mail.notifyByEmail.mock.calls)).not.toContain(NEW)
  })

  it("断られたら知らせない", async () => {
    vi.spyOn(DrizzleEmailChangeRepository.prototype, "confirm").mockRejectedValue(new EmailChangeError("EMAIL_CHANGE_IN_USE"))
    await expect(confirm()).rejects.toMatchObject({ code: "CONFLICT", message: "EMAIL_CHANGE_IN_USE" })
    expect(mail.notifyByEmail).not.toHaveBeenCalled()
  })
})

it("セッションの ID が分からなければ、どちらも断る", async () => {
  await expect(start({ sessionId: undefined })).rejects.toMatchObject({ code: "UNAUTHORIZED" })
  await expect(confirm({ sessionId: undefined })).rejects.toMatchObject({ code: "UNAUTHORIZED" })
  expect(counted).toEqual([])
})
