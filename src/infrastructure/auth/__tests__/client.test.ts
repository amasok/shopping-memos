import { describe, it, expect, vi } from "vitest"

/**
 * Better Auth のクライアント（#61 A5 4.1。design の D5）
 * authClient は Proxy で、どのプロパティも関数に見えるので、createAuthClient に渡すプラグインを確かめる
 */
const created = vi.hoisted(() => ({ options: undefined as { plugins?: { id: string }[] } | undefined }))

vi.mock("better-auth/react", () => ({
  createAuthClient: (options: { plugins?: { id: string }[] }) => {
    created.options = options
    return {}
  },
}))

describe("Better Auth のクライアント（#61 A5 4.1）", () => {
  it("メールのコードとパスキーのプラグインを入れる（パスキーが無効でも入れておく）", async () => {
    await import("../client")
    expect(created.options?.plugins?.map((p) => p.id)).toEqual(["email-otp", "passkey"])
  })
})
