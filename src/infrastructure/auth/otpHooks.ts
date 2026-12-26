import { APIError } from "better-auth/api"
import { clientIpForTurnstile, clientIpKey } from "@/infrastructure/http/clientIp"
import { requiresChallenge } from "@/modules/identity/domain/services/otpAbusePolicy"
import type { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { SEND_OTP_PATH, SIGN_IN_OTP_PATH } from "./authPaths"
import { badRequest, replaceBody } from "./hookRequest"
import { readOtpEmail } from "./otpEmail"

/**
 * メールのコードの送信と照合の hooks（#61 A3a・A3b の D4）
 *
 * server.ts の createAuth が、DB とメールに結び付けた deps を渡して使う。before が値を返したら、
 * プラグインの処理を打ち切ってその値を応答にする（Better Auth の hooks.before の決まり）
 */

/** IP ごとの 24 時間の上限（D4）。otp_events で数える。1 分の上限は authPaths.ts（Better Auth の rateLimit は 1 つのパスに 1 つの窓しか持てない） */
export const IP_LIMITS = { sendPerDay: 20 } as const

/** Turnstile のヘッダ（ログイン画面が付ける。2.4） */
const TURNSTILE_TOKEN_HEADER = "x-turnstile-token"
/**
 * どちらのウィジェットのトークンか（#248）。対話型のチャレンジのトークンなら "challenge"（なければ非表示のウィジェット）。
 * 先に Turnstile を確かめ、通った要求だけアドレスの回数を DB で数えるため、どちらの secret で確かめるかを要求から決める。
 * 偽っても、その secret で siteverify が通らなければ断るだけ
 */
const TURNSTILE_WIDGET_HEADER = "x-turnstile-widget"
const TURNSTILE_WIDGET_CHALLENGE = "challenge"

export interface TurnstileCheck {
  /** Turnstile のトークンを siteverify で確かめる。確かめられなければ false */
  (input: { token: string | null; remoteIp: string; challenge: boolean }): Promise<boolean>
}

/** hooks が読む Better Auth の ctx の一部 */
export interface OtpHookContext {
  path: string
  body?: unknown
  headers?: Headers
  context: { newSession?: unknown }
}

export interface OtpHookDeps {
  now: () => Date
  verifyTurnstile: TurnstileCheck
  otpEvents: Pick<
    OtpEventRepository,
    "addressCounts" | "sentFromIpLast24h" | "guardSend" | "guardVerify" | "recordUnlocked"
  >
  /** 外のアドレスには黙って送らない（Preview だけ） */
  recipientAllowlist?: ReadonlySet<string>
  /** そのアドレスに期限内のコードがあるか */
  hasLiveOtp(email: string): Promise<boolean>
  /** 本人への制限の通知（24 時間に 1 通まで） */
  notifyRestricted(email: string): Promise<void>
  /** 送信数の監視（応答と切り離す） */
  watchSendVolume(): Promise<void>
}

function challengeRequired(): never {
  throw new APIError("FORBIDDEN", { code: "TURNSTILE_CHALLENGE_REQUIRED", message: "Interactive challenge required" })
}

function readBody(ctx: OtpHookContext): Record<string, unknown> {
  if (typeof ctx.body !== "object" || ctx.body === null) badRequest("INVALID_EMAIL", "Invalid email")
  return ctx.body as Record<string, unknown>
}

function requireEmail(body: Record<string, unknown>): string {
  return readOtpEmail(body) ?? badRequest("INVALID_EMAIL", "Invalid email")
}

export function createOtpHooks(deps: OtpHookDeps) {
  const { now, otpEvents } = deps

  /** Turnstile を確かめ、対話型のチャレンジのトークンだったかを返す。通らなければ断る */
  async function requireTurnstile(headers: Headers): Promise<boolean> {
    // どちらの secret で確かめるかは、要求の示すウィジェットで決める（アドレスの状態は見ない）
    const challenge = headers.get(TURNSTILE_WIDGET_HEADER) === TURNSTILE_WIDGET_CHALLENGE
    const ok = await deps.verifyTurnstile({
      token: headers.get(TURNSTILE_TOKEN_HEADER),
      // Cloudflare には丸める前の訪問者の IP を渡す（/64 に丸めたキーではなく）
      remoteIp: clientIpForTurnstile(headers),
      challenge,
    })
    if (ok) return challenge
    // チャレンジのトークンが通らないときは、チャレンジが要る旨を返す（要求だけで決まり、登録の有無を明かさない）
    if (challenge) challengeRequired()
    throw new APIError("FORBIDDEN", { code: "TURNSTILE_FAILED", message: "Bot check failed" })
  }

  /**
   * 送信の前。確かめる順番は Turnstile → アドレスの回数 → IP の回数 → guardSend。
   * 先に Turnstile を確かめる（#248）。通らない要求（bot）では、アドレスの回数を DB で数えず、本人への通知もしない。
   * アドレスに依存しない理由（Turnstile・IP の上限）は、その旨を返してよい（specs「送信の結果でアドレスの存在が分からない」）
   */
  async function beforeSend(ctx: OtpHookContext): Promise<{ success: true } | undefined> {
    const body = readBody(ctx)
    if (body.type !== "sign-in") badRequest("INVALID_OTP_TYPE", "Invalid OTP type")
    const email = requireEmail(body)
    const headers = ctx.headers ?? new Headers()
    const ip = clientIpKey(headers)

    const challengePassed = await requireTurnstile(headers)
    // 狙われたアドレス（送信 20 通・失敗 30 回。IP を問わず、登録の有無も見ない）は、対話型のチャレンジの段階（A3b）。
    // 止めずに、チャレンジ用のウィジェットのトークンでだけ送る。本人に通知する。
    // チャレンジの段階かどうかは登録の有無によらないので、TURNSTILE_CHALLENGE_REQUIRED も登録の有無を明かさない
    if (requiresChallenge(await otpEvents.addressCounts(email, now()))) {
      await deps.notifyRestricted(email)
      if (!challengePassed) challengeRequired()
    }
    if ((await otpEvents.sentFromIpLast24h(ip, now())) >= IP_LIMITS.sendPerDay) {
      throw new APIError("TOO_MANY_REQUESTS", { code: "RATE_LIMITED", message: "Too many requests" })
    }

    // アドレスに結びつく理由は、送ったときと同じ応答で黙って見送る（新しいコードも作らない）
    if (deps.recipientAllowlist && !deps.recipientAllowlist.has(email)) return { success: true }
    const decision = await otpEvents.guardSend(email, ip, now())
    if (decision.kind === "silent") return { success: true }
    // 監視は応答と切り離す（送ったときだけトランザクションが増え、見送ったときとの時間の差が広がらないように）
    await deps.watchSendVolume()

    replaceBody(ctx, { email, type: "sign-in" })
  }

  /** 照合の前 */
  async function beforeVerify(ctx: OtpHookContext): Promise<void> {
    const body = readBody(ctx)
    const email = requireEmail(body)
    const otp = typeof body.otp === "string" ? body.otp : ""

    // コードがない（期限切れで消えた・使った・送っていない）なら、照合として数えずに期限切れと同じ応答
    if (!(await deps.hasLiveOtp(email))) badRequest("OTP_EXPIRED", "OTP expired")
    const ip = clientIpKey(ctx.headers ?? new Headers())
    const decision = await otpEvents.guardVerify(email, ip, now())
    if (decision.kind === "reject") {
      if (decision.reason === "locked") {
        throw new APIError("FORBIDDEN", { code: "OTP_LOCKED", message: "Too many failed attempts" })
      }
      // 1 つのコードの 3 回を超えた: Better Auth の 3 回まちがえたときと同じ応答
      throw new APIError("FORBIDDEN", { code: "TOO_MANY_ATTEMPTS", message: "Too many attempts" })
    }
    // ロックされた、または失敗が 30 回に達してチャレンジの段階に入ったら、本人に通知する（A3b）
    if (decision.locksAfter || requiresChallenge(await otpEvents.addressCounts(email, now()))) {
      await deps.notifyRestricted(email)
    }
    // name・image などは受け付けない（新しいユーザーは name ''。表示名は A4）
    replaceBody(ctx, { email, otp })
  }

  /** 照合が成功した後。ロック・チャレンジの段階を解除する */
  async function afterVerify(ctx: OtpHookContext): Promise<void> {
    if (!ctx.context.newSession) return
    // beforeVerify で正規化した本文のアドレス（照合に使ったもの）を使う
    const email = readOtpEmail(ctx.body)
    if (!email) return
    await otpEvents.recordUnlocked(email, clientIpKey(ctx.headers ?? new Headers()), now())
  }

  async function before(ctx: OtpHookContext): Promise<{ success: true } | undefined> {
    if (ctx.path === SEND_OTP_PATH) return beforeSend(ctx)
    if (ctx.path === SIGN_IN_OTP_PATH) await beforeVerify(ctx)
  }

  async function after(ctx: OtpHookContext): Promise<void> {
    if (ctx.path === SIGN_IN_OTP_PATH) await afterVerify(ctx)
  }

  return { before, after }
}
