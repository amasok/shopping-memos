import { beforeEach, describe, expect, it, vi } from "vitest"

/** なくなった 8 文字の招待コードでの参加（#438 の design.md の D7）。DB に触れたら落とす */
const h = vi.hoisted(() => ({ touched: vi.fn() }))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/db/drizzle/client", () => ({
  db: new Proxy({}, { get: (_, key) => h.touched(String(key)) }),
}))

import { identityRouter } from "@/infrastructure/trpc/routers/identity"

const caller = identityRouter.createCaller({ userId: "user-me" })

beforeEach(() => h.touched.mockClear())

describe("identity.joinByInviteCode（#438）", () => {
  it.each(["ABCD2345", "ABC234", "  ABCD2345  "])(
    "古いアプリからコード %j を送っても、DB を見ずに、前と同じ文で断る",
    async (inviteCode) => {
      await expect(caller.joinByInviteCode({ inviteCode })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "招待コードが無効か、有効期限が切れています。グループの管理者に確認してください",
      })
      expect(h.touched).not.toHaveBeenCalled()
    }
  )

  it("何度送っても同じ文で断る（回数の上限の文に変わらない）", async () => {
    for (let i = 0; i < 40; i++) {
      await expect(caller.joinByInviteCode({ inviteCode: "ABCD2345" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    }
  })

  it("ログインしていなければ UNAUTHORIZED", async () => {
    await expect(identityRouter.createCaller({}).joinByInviteCode({ inviteCode: "ABCD2345" })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    })
  })
})
