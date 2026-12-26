// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { SEEN_INTERVAL_MS, recordUserSeen } from "@/modules/identity/infrastructure/repositories/userActivity"
import { resolveAuthEnv } from "../env"
import { createAuth } from "../server"

vi.mock("@/modules/identity/infrastructure/repositories/userActivity", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordUserSeen: vi.fn(async () => {}),
}))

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
