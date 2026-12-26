// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { APIError } from "better-auth/api"
import { resolveAuthEnv } from "../env"
import { createAuth, SEND_OTP_PATH, SIGN_IN_OTP_PATH, type AuthDeps } from "../server"

/**
 * コードの送信・照合の hooks の順番と応答、パスごとの回数の上限（#61 A3a・A3b、#248、#388）。
 * createAuth に渡る設定をそのまま呼ぶ。実 DB を通す確かめは better-auth.db.test.ts など
 */
const NOW = new Date("2026-12-08T03:00:00.000Z")
const EMAIL = "taro@example.com"
const IP = "203.0.113.7"

/** 呼ばれた順 */
let calls: string[]
let turnstileOk: boolean
let addressCounts: { sentLast24h: number; failuresSinceUnlockLast24h: number }
let sentFromIp: number
let sendDecision: { kind: string }
let verifyDecision: { kind: string; reason?: string; locksAfter?: boolean }
let liveOtp: boolean
let allowlist: Set<string> | undefined

const verifyTurnstile = vi.fn()
const sendNotice = vi.fn()
const recordUnlocked = vi.fn()
const guardVerify = vi.fn()
const guardSend = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  calls = []
  turnstileOk = true
  addressCounts = { sentLast24h: 0, failuresSinceUnlockLast24h: 0 }
  sentFromIp = 0
  sendDecision = { kind: "send" }
  verifyDecision = { kind: "verify", locksAfter: false }
  liveOtp = true
  allowlist = undefined
  verifyTurnstile.mockImplementation(async () => (calls.push("turnstile"), turnstileOk))
  sendNotice.mockImplementation(async () => void calls.push("notice"))
  guardSend.mockImplementation(async () => (calls.push("guardSend"), sendDecision))
  guardVerify.mockImplementation(async () => (calls.push("guardVerify"), verifyDecision))
})

function setup() {
  const otpEvents = {
    addressCounts: async () => (calls.push("address"), addressCounts),
    sentFromIpLast24h: async () => (calls.push("ip"), sentFromIp),
    guardSend,
    guardVerify,
    recordUnlocked,
    notifyOnce: async () => true,
    checkAlert: async () => (calls.push("volume"), { alert: false, sentLast24h: 0 }),
  }
  const rows = async () => (calls.push("liveOtp"), liveOtp ? [{ id: "v1" }] : [])
  const db = { select: () => ({ from: () => ({ where: () => ({ limit: rows }) }) }) }
  return createAuth({
    db: db as unknown as AuthDeps["db"],
    env: resolveAuthEnv({}),
    emailSender: { async sendOtp() {}, sendNotice },
    otpEvents: otpEvents as unknown as AuthDeps["otpEvents"],
    verifyTurnstile,
    recipientAllowlist: allowlist,
    now: () => NOW,
  })
}

interface HookInput {
  path: string
  body?: unknown
  headers?: Record<string, string>
  newSession?: unknown
}

function run(hook: "before" | "after", { path, body, headers = {}, newSession = null }: HookInput): Promise<unknown> {
  const handler = setup().options.hooks[hook] as unknown as (ctx: unknown) => Promise<unknown>
  return handler({ path, body, headers: new Headers({ "x-real-ip": IP, ...headers }), context: { newSession } })
}

const send = (body: unknown = { email: EMAIL, type: "sign-in" }, headers?: Record<string, string>) =>
  run("before", { path: SEND_OTP_PATH, body, headers })
const verify = (body: unknown = { email: EMAIL, otp: "123456" }) => run("before", { path: SIGN_IN_OTP_PATH, body })

async function errorOf(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  )
  expect(error).toBeInstanceOf(APIError)
  const { status, body } = error as APIError
  return { status, ...body }
}

const CHALLENGE_REQUIRED = {
  status: "FORBIDDEN",
  code: "TURNSTILE_CHALLENGE_REQUIRED",
  message: "Interactive challenge required",
}

describe("コードの送信", () => {
  it("Turnstile → アドレスの回数 → IP の回数 → guardSend の順に確かめ、本文を許したキーだけにして進む", async () => {
    const body = { email: " Taro@Example.com ", type: "sign-in", name: "x", image: "y" }
    await expect(send(body, { "x-turnstile-token": "tok" })).resolves.toBeUndefined()
    expect(calls).toEqual(["turnstile", "address", "ip", "guardSend", "volume"])
    expect(verifyTurnstile).toHaveBeenCalledWith({ token: "tok", remoteIp: IP, challenge: false })
    expect(guardSend).toHaveBeenCalledWith(EMAIL, IP, NOW)
    expect(body).toEqual({ email: EMAIL, type: "sign-in" })
  })

  it.each([
    ["本文がオブジェクトでない", undefined, "INVALID_EMAIL"],
    ["本文が null", null, "INVALID_EMAIL"],
    ["種類が違う", { email: EMAIL, type: "forget-password" }, "INVALID_OTP_TYPE"],
    ["種類もアドレスもない", {}, "INVALID_OTP_TYPE"],
    ["アドレスの形が違う", { email: "x", type: "sign-in" }, "INVALID_EMAIL"],
  ])("%sなら、何も確かめずに 400", async (_label, body, code) => {
    expect(await errorOf(send(body === undefined ? "" : body))).toMatchObject({ status: "BAD_REQUEST", code })
    expect(calls).toEqual([])
  })

  it("Turnstile を通らなければ、アドレスも IP も数えない", async () => {
    turnstileOk = false
    expect(await errorOf(send())).toEqual({ status: "FORBIDDEN", code: "TURNSTILE_FAILED", message: "Bot check failed" })
    expect(calls).toEqual(["turnstile"])
  })

  it("対話型のトークンが通らなければ、チャレンジが要る旨を返す", async () => {
    turnstileOk = false
    expect(await errorOf(send(undefined, { "x-turnstile-widget": "challenge" }))).toEqual(CHALLENGE_REQUIRED)
    expect(verifyTurnstile).toHaveBeenCalledWith(expect.objectContaining({ challenge: true }))
    expect(calls).toEqual(["turnstile"])
  })

  it("狙われたアドレスは、本人に知らせてチャレンジを求め、IP は数えない", async () => {
    addressCounts.sentLast24h = 20
    sentFromIp = 20
    expect(await errorOf(send())).toEqual(CHALLENGE_REQUIRED)
    expect(calls).toEqual(["turnstile", "address", "notice"])
    expect(sendNotice).toHaveBeenCalledWith({ to: EMAIL, notice: { kind: "otp-locked" } })
  })

  it("狙われたアドレスでも、対話型のトークンなら本人に知らせて先に進む", async () => {
    addressCounts.sentLast24h = 20
    await expect(send(undefined, { "x-turnstile-widget": "challenge" })).resolves.toBeUndefined()
    expect(calls).toEqual(["turnstile", "address", "notice", "ip", "guardSend", "volume"])
  })

  it("IP の 24 時間の上限は 20 通。達したら guardSend に進まない", async () => {
    sentFromIp = 19
    await expect(send()).resolves.toBeUndefined()
    calls = []
    sentFromIp = 20
    expect(await errorOf(send())).toEqual({
      status: "TOO_MANY_REQUESTS",
      code: "RATE_LIMITED",
      message: "Too many requests",
    })
    expect(calls).toEqual(["turnstile", "address", "ip"])
  })

  it("アドレスの理由で見送るときは、送ったときと同じ応答にして、送信数も数えない", async () => {
    sendDecision = { kind: "silent" }
    await expect(send()).resolves.toEqual({ success: true })
    expect(calls).toEqual(["turnstile", "address", "ip", "guardSend"])
  })

  it("許可リストにないアドレスは、記録せずに同じ応答で見送る", async () => {
    allowlist = new Set(["other@example.com"])
    await expect(send()).resolves.toEqual({ success: true })
    expect(calls).toEqual(["turnstile", "address", "ip"])
  })
})

describe("コードの照合", () => {
  it("期限内のコードを確かめてから数え、本文を許したキーだけにして進む", async () => {
    const body = { email: " Taro@Example.com ", otp: "123456", name: "x", image: "y" }
    await expect(verify(body)).resolves.toBeUndefined()
    expect(calls).toEqual(["liveOtp", "guardVerify", "address"])
    expect(guardVerify).toHaveBeenCalledWith(EMAIL, IP, NOW)
    expect(body).toEqual({ email: EMAIL, otp: "123456" })
  })

  it("文字列でないコードは空として照合に進む", async () => {
    const body = { email: EMAIL, otp: 123456 }
    await verify(body)
    expect(body).toEqual({ email: EMAIL, otp: "" })
  })

  it.each([
    ["本文が null", null],
    ["アドレスの形が違う", { email: "x", otp: "123456" }],
  ])("%sなら、何も確かめずに 400", async (_label, body) => {
    expect(await errorOf(verify(body))).toMatchObject({ status: "BAD_REQUEST", code: "INVALID_EMAIL" })
    expect(calls).toEqual([])
  })

  it("期限内のコードがなければ、照合として数えない", async () => {
    liveOtp = false
    expect(await errorOf(verify())).toEqual({ status: "BAD_REQUEST", code: "OTP_EXPIRED", message: "OTP expired" })
    expect(calls).toEqual(["liveOtp"])
  })

  it.each([
    ["locked", "OTP_LOCKED", "Too many failed attempts"],
    ["code-attempts-exceeded", "TOO_MANY_ATTEMPTS", "Too many attempts"],
  ])("%s で断るときの応答は %s（本人には知らせない）", async (reason, code, message) => {
    verifyDecision = { kind: "reject", reason }
    expect(await errorOf(verify())).toEqual({ status: "FORBIDDEN", code, message })
    expect(calls).toEqual(["liveOtp", "guardVerify"])
  })

  it("この照合でロックされるなら、本人に知らせて照合に進む", async () => {
    verifyDecision = { kind: "verify", locksAfter: true }
    await expect(verify()).resolves.toBeUndefined()
    expect(calls).toEqual(["liveOtp", "guardVerify", "notice"])
  })

  it("失敗が 30 回に達したら、本人に知らせて照合に進む", async () => {
    addressCounts.failuresSinceUnlockLast24h = 30
    await expect(verify()).resolves.toBeUndefined()
    expect(calls).toEqual(["liveOtp", "guardVerify", "address", "notice"])
  })
})

describe("照合の後", () => {
  const body = { email: EMAIL, otp: "123456" }

  it("ログインできたら、ロックの解除を記録する", async () => {
    await expect(run("after", { path: SIGN_IN_OTP_PATH, body, newSession: { user: {} } })).resolves.toBeUndefined()
    expect(recordUnlocked).toHaveBeenCalledExactlyOnceWith(EMAIL, IP, NOW)
  })

  it("ログインできていなければ記録しない。送信の後も記録しない", async () => {
    await run("after", { path: SIGN_IN_OTP_PATH, body })
    await run("after", { path: SEND_OTP_PATH, body, newSession: { user: {} } })
    expect(recordUnlocked).not.toHaveBeenCalled()
  })
})

it("コードの送信・照合でないパスは、何も確かめずに通す", async () => {
  await expect(run("before", { path: "/sign-out", body: { a: 1 } })).resolves.toBeUndefined()
  expect(calls).toEqual([])
})

it("パスごとの 1 分の上限。書いていないパスは Better Auth の既定の上限になる", () => {
  const perMinute = (max: number) => ({ window: 60, max })
  expect(setup().options.rateLimit.customRules).toEqual({
    "/email-otp/send-verification-otp": perMinute(3),
    "/sign-in/email-otp": perMinute(10),
    "/get-session": false,
    "/passkey/verify-authentication": perMinute(10),
    "/passkey/generate-authenticate-options": perMinute(20),
    "/passkey/generate-register-options": perMinute(10),
    "/passkey/verify-registration": perMinute(10),
    "/passkey/delete-passkey": perMinute(10),
  })
})
