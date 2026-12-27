// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { SEEN_INTERVAL_MS, recordUserSeen } from "@/modules/identity/infrastructure/repositories/userActivity"
import { SIGN_IN_OTP_PATH } from "../authPaths"
import { resolveAuthEnv } from "../env"
import { createAuth } from "../server"

vi.mock("@/modules/identity/infrastructure/repositories/userActivity", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordUserSeen: vi.fn(async () => {}),
}))

/** コードのログインで作ったセッションの、アドレスの確かめ（#462 の design D4）。実 DB での重なりは email-change-login.db.test.ts */
describe("アドレスの変更と重なったログイン", () => {
  afterEach(() => {
    vi.mocked(recordUserSeen).mockClear()
    vi.restoreAllMocks()
  })

  const now = new Date("2026-12-28T00:00:00Z")
  const session = { id: "s", token: "t", userId: "user-1", expiresAt: now, createdAt: now, updatedAt: now }

  function setup(findUser: () => Promise<{ id: string }[]>) {
    const removed = vi.fn(async () => {})
    const db = {
      select: () => ({ from: () => ({ where: findUser }) }),
      delete: () => ({ where: removed }),
    }
    const auth = createAuth({
      db: db as never,
      env: resolveAuthEnv({}),
      emailSender: { async sendOtp() {}, async sendNotice() {} },
      otpEvents: {} as never,
      verifyTurnstile: async () => true,
      now: () => now,
    })
    const ctx = { path: SIGN_IN_OTP_PATH, body: { email: "a@example.com", otp: "123456" } }
    return { removed, work: () => auth.options.databaseHooks.session.create.after(session, ctx as never) }
  }

  it.each([
    ["今のアドレスでなければ", async () => []],
    ["DB のエラーで確かめられなければ", async () => Promise.reject(new Error("Failed query: params: a@example.com"))],
  ])("%s、作ったセッションを消し、期限切れのコードと同じエラーにする", async (_name, findUser) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const { removed, work } = setup(findUser)
    await expect(work()).rejects.toMatchObject({ body: { code: "OTP_EXPIRED" } })
    expect(removed).toHaveBeenCalledTimes(1)
    expect(recordUserSeen).not.toHaveBeenCalled()
    expect(JSON.stringify(log.mock.calls)).not.toContain("a@example.com")
  })
})

/** セッションの延長を、使った日に数える配線（#299 の段階 6）。実 DB での動きは session.db.test.ts */
describe("セッションの延長と最後に使った日時", () => {
  afterEach(() => vi.mocked(recordUserSeen).mockClear())

  it("セッションを延ばすと、本人の最後に使った日時を、1 日に 1 回まで進める", async () => {
    const now = new Date("2026-12-26T00:00:00Z")
    const db = {} as never
    const auth = createAuth({
      db,
      env: resolveAuthEnv({}),
      emailSender: { async sendOtp() {}, async sendNotice() {} },
      otpEvents: {} as never,
      verifyTurnstile: async () => true,
      now: () => now,
    })
    const session = {
      id: "s",
      token: "t",
      userId: "user-1",
      expiresAt: now,
      createdAt: now,
      updatedAt: now,
    }
    await auth.options.databaseHooks.session.update.after(session)
    expect(recordUserSeen).toHaveBeenCalledExactlyOnceWith(db, "user-1", now, { minIntervalMs: SEEN_INTERVAL_MS })
  })
})
