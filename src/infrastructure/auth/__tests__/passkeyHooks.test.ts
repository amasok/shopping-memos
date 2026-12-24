// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest"
import { APIError } from "better-auth/api"
import {
  createPasskeyHooks,
  PASSKEY_PATHS,
  type PasskeyHookContext,
  type PasskeyHookDeps,
  type PasskeySession,
} from "../passkeyHooks"

/**
 * パスキーの API の hooks の判断（#61 A5。design の D4）。実 DB を通す確かめは passkey.db.test.ts
 */
const NOW = new Date("2026-12-08T03:00:00.000Z")
const FRESH: PasskeySession = { userId: "u1", email: "taro@example.com", createdAt: new Date(NOW.getTime() - 60_000) }
const STALE: PasskeySession = { ...FRESH, createdAt: new Date(NOW.getTime() - 601_000) }

let session: PasskeySession | null
let deps: { [K in keyof PasskeyHookDeps]: ReturnType<typeof vi.fn> }

beforeEach(() => {
  session = FRESH
  deps = {
    now: vi.fn(() => NOW),
    getSession: vi.fn(async () => session),
    clientIp: vi.fn(() => "10.0.0.1"),
    countPasskeys: vi.fn(async () => 0),
    removeIfOverLimit: vi.fn(async () => false),
    recordAdded: vi.fn(async () => {}),
    deleteOwnPasskey: vi.fn(async () => ({ name: "iPhone" })),
    passkeyOwner: vi.fn(async () => "u1"),
    userEmail: vi.fn(async () => "taro@example.com"),
    checkRegistration: vi.fn(async () => ({ kind: "allow" })),
    guardRegistration: vi.fn(async () => ({ kind: "allow" })),
    recordUnlocked: vi.fn(async () => {}),
    notify: vi.fn(async () => {}),
  }
})

function hooks() {
  return createPasskeyHooks(deps as unknown as PasskeyHookDeps)
}

function ctx(path: string, extra: Partial<PasskeyHookContext> = {}): PasskeyHookContext {
  return { path, headers: new Headers(), context: {}, ...extra }
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(APIError)
    return (error as APIError).body?.code
  }
  return undefined
}

describe("登録のオプション", () => {
  it("10 分以内のセッションなら通し、query の name を消す（user.name はメールアドレスにする）", async () => {
    const query: Record<string, unknown> = { name: "偽の名前" }
    await expect(hooks().before(ctx(PASSKEY_PATHS.generateRegisterOptions, { query }))).resolves.toBeUndefined()
    expect(query).not.toHaveProperty("name")
    expect(deps.checkRegistration).toHaveBeenCalledWith("taro@example.com", "10.0.0.1", NOW)
  })

  it.each([
    ["セッションがない", null, "UNAUTHORIZED"],
    ["メールアドレスがない", { ...FRESH, email: null }, "UNAUTHORIZED"],
    ["10 分を過ぎている", STALE, "SESSION_NOT_FRESH"],
  ])("%s と断る", async (_label, s, code) => {
    session = s
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.generateRegisterOptions)))).toBe(code)
    expect(deps.checkRegistration).not.toHaveBeenCalled()
  })

  it("10 個あると PASSKEY_LIMIT", async () => {
    deps.countPasskeys.mockResolvedValue(10)
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.generateRegisterOptions)))).toBe("PASSKEY_LIMIT")
  })

  it("登録の回数の上限なら PASSKEY_CHANGE_LIMIT", async () => {
    deps.checkRegistration.mockResolvedValue({ kind: "reject" })
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.generateRegisterOptions)))).toBe("PASSKEY_CHANGE_LIMIT")
  })
})

describe("登録の確認", () => {
  it("本文を response と正規化した名前だけにする（createSession などは落とす）", async () => {
    const body: Record<string, unknown> = { response: { id: "c1" }, name: " ｉＰｈｏｎｅ ", createSession: true }
    await hooks().before(ctx(PASSKEY_PATHS.verifyRegistration, { body }))
    expect(body).toEqual({ response: { id: "c1" }, name: "iPhone" })
    expect(deps.guardRegistration).toHaveBeenCalledWith("taro@example.com", "10.0.0.1", NOW)
  })

  it("10 分を過ぎていると数えずに断る", async () => {
    session = STALE
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.verifyRegistration, { body: {} })))).toBe("SESSION_NOT_FRESH")
    expect(deps.guardRegistration).not.toHaveBeenCalled()
  })

  it.each([
    ["本文がない", undefined, "INVALID_PASSKEY_RESPONSE"],
    ["名前に制御文字がある", { response: {}, name: "a\u0000b" }, "INVALID_PASSKEY_NAME"],
    ["名前が長すぎる", { response: {}, name: "あ".repeat(33) }, "INVALID_PASSKEY_NAME"],
  ])("%s と 400", async (_label, body, code) => {
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.verifyRegistration, { body })))).toBe(code)
    expect(deps.guardRegistration).not.toHaveBeenCalled()
  })

  it("上限や回数で断る", async () => {
    deps.countPasskeys.mockResolvedValue(10)
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.verifyRegistration, { body: { response: {} } })))).toBe(
      "PASSKEY_LIMIT"
    )
    deps.countPasskeys.mockResolvedValue(0)
    deps.guardRegistration.mockResolvedValue({ kind: "reject" })
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.verifyRegistration, { body: { response: {} } })))).toBe(
      "PASSKEY_CHANGE_LIMIT"
    )
  })

  it("成功したら本人に追加の通知を送る", async () => {
    await hooks().after(ctx(PASSKEY_PATHS.verifyRegistration, { context: { returned: { userId: "u1", name: "Mac" } } }))
    expect(deps.notify).toHaveBeenCalledWith("taro@example.com", { kind: "passkey-added", passkeyName: "Mac" })
  })

  it("登録した後に上限を超えていたら、いま登録した行を消して PASSKEY_LIMIT で断り、通知しない（#250）", async () => {
    deps.removeIfOverLimit.mockResolvedValue(true)
    const after = hooks().after(
      ctx(PASSKEY_PATHS.verifyRegistration, { context: { returned: { id: "pk1", userId: "u1", name: "Mac" } } })
    )
    expect(await codeOf(after)).toBe("PASSKEY_LIMIT")
    expect(deps.removeIfOverLimit).toHaveBeenCalledWith("u1", "pk1")
    expect(deps.notify).not.toHaveBeenCalled()
  })

  it("件数の数え直しが失敗しても、登録の応答は変えずに本人へ通知する", async () => {
    deps.removeIfOverLimit.mockRejectedValue(new Error("Failed query: select 1\nparams: secret-user"))
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await hooks().after(ctx(PASSKEY_PATHS.verifyRegistration, { context: { returned: { id: "pk1", userId: "u1" } } }))
      expect(deps.notify).toHaveBeenCalledWith("taro@example.com", { kind: "passkey-added", passkeyName: undefined })
      expect(errorLog).toHaveBeenCalledTimes(1)
      // DB のエラーの中身（SQL・params）は出さない（#313）
      expect(errorLog.mock.calls[0].every((v) => typeof v === "string" && !v.includes("secret-user"))).toBe(true)
    } finally {
      errorLog.mockRestore()
    }
  })

  it("登録した後に上限を超えていなければ、行を残して通知する", async () => {
    await hooks().after(ctx(PASSKEY_PATHS.verifyRegistration, { context: { returned: { id: "pk1", userId: "u1" } } }))
    expect(deps.removeIfOverLimit).toHaveBeenCalledWith("u1", "pk1")
    expect(deps.notify).toHaveBeenCalled()
  })

  it.each([
    ["失敗（APIError）", new APIError("BAD_REQUEST")],
    ["返り値がない", undefined],
    ["userId がない", { name: "Mac" }],
  ])("%s なら通知しない", async (_label, returned) => {
    await hooks().after(ctx(PASSKEY_PATHS.verifyRegistration, { context: { returned } }))
    expect(deps.notify).not.toHaveBeenCalled()
  })

  describe("お知らせ（#376）", () => {
    const register = (returned: unknown = { id: "pk1", userId: "u1" }) =>
      hooks().after(ctx(PASSKEY_PATHS.verifyRegistration, { context: { returned } }))

    it("成功したら残す。メールアドレスが読めなくても残す", async () => {
      deps.userEmail.mockRejectedValue(new Error("decrypt failed"))
      await expect(register()).rejects.toThrow("decrypt failed")
      expect(deps.recordAdded).toHaveBeenCalledExactlyOnceWith("u1")
    })

    it("上限を超えて取り消した登録と、失敗した登録では残さない", async () => {
      await register(new APIError("BAD_REQUEST"))
      deps.removeIfOverLimit.mockResolvedValue(true)
      expect(await codeOf(register())).toBe("PASSKEY_LIMIT")
      expect(deps.recordAdded).not.toHaveBeenCalled()
    })

    it("件数の数え直しが失敗しても残す", async () => {
      deps.removeIfOverLimit.mockRejectedValue(new Error("db down"))
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})
      await register()
      errorLog.mockRestore()
      expect(deps.recordAdded).toHaveBeenCalledExactlyOnceWith("u1")
    })

    it("残せなくても登録とメールは止めず、ログに DB のエラーの中身を出さない", async () => {
      deps.recordAdded.mockRejectedValue(new Error("Failed query: insert\nparams: secret-user"))
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        await register()
        expect(deps.notify).toHaveBeenCalledTimes(1)
        expect(errorLog).toHaveBeenCalledTimes(1)
        expect(String(errorLog.mock.calls[0])).not.toContain("secret-user")
      } finally {
        errorLog.mockRestore()
      }
    })
  })

  it("ユーザーのメールアドレスがなければ通知しない", async () => {
    deps.userEmail.mockResolvedValue(null)
    await hooks().after(ctx(PASSKEY_PATHS.verifyRegistration, { context: { returned: { userId: "u1" } } }))
    expect(deps.notify).not.toHaveBeenCalled()
  })
})

describe("削除", () => {
  it("本人の行を消して削除の通知を送り、プラグインの処理の代わりに応答する", async () => {
    const result = await hooks().before(ctx(PASSKEY_PATHS.deletePasskey, { body: { id: "p1" } }))
    expect(result).toEqual({ status: true })
    expect(deps.deleteOwnPasskey).toHaveBeenCalledWith("p1", "u1")
    expect(deps.notify).toHaveBeenCalledWith("taro@example.com", { kind: "passkey-removed", passkeyName: "iPhone" })
  })

  it("ほかの人の行・ない行は 404 で、通知しない", async () => {
    deps.deleteOwnPasskey.mockResolvedValue(null)
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.deletePasskey, { body: { id: "p9" } })))).toBe(
      "PASSKEY_NOT_FOUND"
    )
    expect(deps.notify).not.toHaveBeenCalled()
  })

  it("id がなければ 400、10 分を過ぎていれば消さない", async () => {
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.deletePasskey, { body: {} })))).toBe("INVALID_PASSKEY_ID")
    session = STALE
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.deletePasskey, { body: { id: "p1" } })))).toBe(
      "SESSION_NOT_FRESH"
    )
    expect(deps.deleteOwnPasskey).not.toHaveBeenCalled()
  })
})

describe("パスキーでの確かめ（verify-authentication）", () => {
  const body = { response: { id: "cred-1" } }

  it("ログインしていなければ持ち主を確かめずに通す（ログイン画面のパスキー）", async () => {
    session = null
    await expect(hooks().before(ctx(PASSKEY_PATHS.verifyAuthentication, { body }))).resolves.toBeUndefined()
    expect(deps.passkeyOwner).not.toHaveBeenCalled()
  })

  it("ログイン中は本人のパスキーなら通す（10 分を過ぎていても）", async () => {
    session = STALE
    await expect(hooks().before(ctx(PASSKEY_PATHS.verifyAuthentication, { body }))).resolves.toBeUndefined()
    expect(deps.passkeyOwner).toHaveBeenCalledWith("cred-1")
  })

  it.each([
    ["別のユーザーのパスキー", "u2", body],
    ["登録されていないパスキー", null, body],
    ["credential ID がない", "u1", { response: {} }],
  ])("ログイン中に %s なら PASSKEY_USER_MISMATCH", async (_label, owner, b) => {
    deps.passkeyOwner.mockResolvedValue(owner)
    expect(await codeOf(hooks().before(ctx(PASSKEY_PATHS.verifyAuthentication, { body: b })))).toBe(
      "PASSKEY_USER_MISMATCH"
    )
  })

  it("パスキーでログインしたらロックを解除する（アドレスは正規化する）", async () => {
    await hooks().after(
      ctx(PASSKEY_PATHS.verifyAuthentication, { context: { newSession: { user: { email: " Taro@Example.com " } } } })
    )
    expect(deps.recordUnlocked).toHaveBeenCalledWith("taro@example.com", "10.0.0.1", NOW)
  })

  it("ログインの応答から、画像の URL と email の HMAC を外す（ほかの項目は残す。#306）", async () => {
    const returned = {
      session: { id: "s1" },
      user: { id: "u1", name: "太郎", image: "https://lh3.googleusercontent.com/a", emailHash: "h" },
    }
    await expect(hooks().after(ctx(PASSKEY_PATHS.verifyAuthentication, { context: { returned } }))).resolves.toEqual({
      session: { id: "s1" },
      user: { id: "u1", name: "太郎" },
    })
  })

  it.each([[new Error("x")], [undefined], [null], [{ status: false }]])("失敗の応答は変えない", async (returned) => {
    await expect(
      hooks().after(ctx(PASSKEY_PATHS.verifyAuthentication, { context: { returned } }))
    ).resolves.toBeUndefined()
  })

  it("セッションができなかったら何もしない", async () => {
    await hooks().after(ctx(PASSKEY_PATHS.verifyAuthentication, { context: { newSession: null } }))
    expect(deps.recordUnlocked).not.toHaveBeenCalled()
  })
})

it("ほかのパスキーの API（一覧など）はそのまま通す", async () => {
  await expect(hooks().before(ctx(PASSKEY_PATHS.listPasskeys))).resolves.toBeUndefined()
  await expect(hooks().after(ctx(PASSKEY_PATHS.listPasskeys))).resolves.toBeUndefined()
  expect(deps.getSession).not.toHaveBeenCalled()
})
