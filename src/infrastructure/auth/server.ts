import { createHmac, hkdfSync, randomUUID } from "node:crypto"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api"
import { nextCookies } from "better-auth/next-js"
import { emailOTP } from "better-auth/plugins/email-otp"
import { passkey } from "@better-auth/passkey"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import { and, count, eq, gt } from "drizzle-orm"
import * as schema from "@/infrastructure/db/drizzle/schema"
import { isSessionFresh, SESSION_FRESH_AGE_SECONDS } from "@/lib/auth/passkey"
import { OTP_POLICY, requiresChallenge } from "@/modules/identity/domain/services/otpAbusePolicy"
import { hasReachedPasskeyLimit } from "@/modules/identity/domain/services/passkeyPolicy"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { normalizeEmail } from "@/shared/schemas/email"
import { passkeyNameSchema } from "@/shared/schemas/passkey"
import { createEmailSender, resolveEmailConfig, type EmailNotice, type EmailSender } from "./email"
import { resolveAuthEnv, type AuthEnv } from "./env"
import { clientIpForTurnstile, clientIpKey, IPV6_SUBNET, CLIENT_IP_HEADERS } from "./ip"
import { readOtpEmail } from "./otpEmail"

/**
 * Better Auth の本体（#61 A3a 2.x。change 61-a3-email-otp-login の design の D1・D3〜D5）
 *
 * 最初に使うときに作る（getAuth）。モジュールの読み込みで作ると、`next build` が環境変数の確認で落ちるため（A1 の申し送り）。
 * Auth.js（index.ts）は、置き換えが終わる 5.5 まで並べて残す
 */

type Db = PostgresJsDatabase<typeof schema>

export const SEND_OTP_PATH = "/email-otp/send-verification-otp"
export const SIGN_IN_OTP_PATH = "/sign-in/email-otp"

/** IP ごとの上限（D4）。1 分の分は Better Auth の rateLimit、24 時間の分は otp_events で数える（rateLimit は 1 つのパスに 1 つの窓しか持てない） */
export const IP_LIMITS = {
  sendPerMinute: 3,
  sendPerDay: 20,
  verifyPerMinute: 10,
} as const

/** Turnstile のヘッダ（ログイン画面が付ける。2.4） */
export const TURNSTILE_TOKEN_HEADER = "x-turnstile-token"

/** Better Auth の既定の API のうち、A3a で使わないもの（route の許可リスト（3.2）と重ねてかける。D4） */
export const DISABLED_PATHS = [
  "/sign-up/email",
  "/sign-in/email",
  "/sign-in/social",
  "/link-social",
  "/unlink-account",
  "/list-accounts",
  "/update-user",
  "/delete-user",
  "/change-email",
  "/change-password",
  "/set-password",
  "/request-password-reset",
  "/reset-password",
  "/send-verification-email",
  "/verify-email",
  "/email-otp/verify-email",
  "/email-otp/check-verification-otp",
  "/email-otp/request-password-reset",
  "/email-otp/reset-password",
  "/forget-password/email-otp",
  "/email-otp/request-email-change",
  "/email-otp/change-email",
  // パスキーの名前の変更は開かない（#61 A5 の D4。route の許可リストにも入れない）
  "/passkey/update-passkey",
]

/** パスキーの API（#61 A5 の D4） */
export const PASSKEY_PATHS = {
  generateRegisterOptions: "/passkey/generate-register-options",
  verifyRegistration: "/passkey/verify-registration",
  generateAuthenticateOptions: "/passkey/generate-authenticate-options",
  verifyAuthentication: "/passkey/verify-authentication",
  listPasskeys: "/passkey/list-user-passkeys",
  deletePasskey: "/passkey/delete-passkey",
} as const

/** パスキーの API の IP ごとの 1 分の上限（D4）。ユーザーごと・24 時間の登録の上限は otp_events で数える */
export const PASSKEY_RATE_LIMITS = {
  verifyAuthenticationPerMinute: 10,
  // ログイン画面を開くたびに Conditional UI が呼ぶ
  generateAuthenticateOptionsPerMinute: 20,
  changePerMinute: 10,
} as const

export interface TurnstileCheck {
  /** Turnstile のトークンを siteverify で確かめる。確かめられなければ false */
  (input: { token: string | null; remoteIp: string; challenge: boolean }): Promise<boolean>
}

export interface AuthDeps {
  db: Db
  env: AuthEnv
  emailSender: EmailSender
  otpEvents: OtpEventRepository
  verifyTurnstile: TurnstileCheck
  /** 送信数の監視の知らせの宛先（OTP_ALERT_EMAIL。A3b）。なければログの警告だけ */
  alertEmail?: string
  /** EMAIL_RECIPIENT_ALLOWLIST（Preview だけ）。外のアドレスには黙って送らない（新しいコードも作らない） */
  recipientAllowlist?: ReadonlySet<string>
  /** メールの送信を応答と切り離す（Next.js の after）。なければ送り終わるまで待つ */
  runInBackground?: (task: Promise<unknown>) => void
  now?: () => Date
}

/** OTP を DB に持つときのハッシュ（D1）。BETTER_AUTH_SECRET から用途のラベルを付けて HKDF で鍵を導出し、HMAC-SHA256 にする */
export function createOtpHasher(secret: string): (otp: string) => Promise<string> {
  const key = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "shopping-memos:otp-hash", 32))
  return async (otp) => createHmac("sha256", key).update(otp).digest("base64url")
}

function badRequest(code: string, message: string): never {
  throw new APIError("BAD_REQUEST", { code, message })
}

/**
 * 本文を、許したキーだけにして書き換える。hooks.before から { context: { body } } を返すと、
 * Better Auth は元の本文と混ぜる（defu）ので、余計なキー（name・image など）が残る。そのため本文そのものを書き換える
 */
function replaceBody(ctx: { body?: unknown }, next: Record<string, unknown>): void {
  const body = ctx.body as Record<string, unknown>
  for (const key of Object.keys(body)) delete body[key]
  Object.assign(body, next)
}

export function createAuth(deps: AuthDeps) {
  const now = deps.now ?? (() => new Date())
  const { env } = deps

  /**
   * そのアドレスに期限内のコードがあるか。Better Auth は期限切れの検証の行を、ほかのリクエストのついでに全体から消すので、
   * 期限切れのコードを入れたときに「不一致」になることがある。行がなければ照合に進まず、期限切れと同じ応答にする
   */
  async function hasLiveOtp(email: string): Promise<boolean> {
    const rows = await deps.db
      .select({ id: schema.authVerifications.id })
      .from(schema.authVerifications)
      .where(
        and(
          eq(schema.authVerifications.identifier, `sign-in-otp-${email}`),
          gt(schema.authVerifications.expiresAt, new Date())
        )
      )
      .limit(1)
    return rows.length > 0
  }

  /** IP ごとの 24 時間の送信の上限（otp_events の sent を IP で数える） */
  async function sentFromIpToday(ip: string): Promise<number> {
    const since = new Date(now().getTime() - 24 * 60 * 60 * 1000)
    const [row] = await deps.db
      .select({ n: count() })
      .from(schema.otpEvents)
      .where(and(eq(schema.otpEvents.kind, "sent"), eq(schema.otpEvents.ip, ip), gt(schema.otpEvents.createdAt, since)))
    return row?.n ?? 0
  }

  /** 応答と切り離して動かす（runInBackground がなければ終わるまで待つ）。失敗はログに出すだけ */
  async function runDetached(label: string, work: () => Promise<void>): Promise<void> {
    const task = work().catch((error: unknown) => {
      console.error(`[auth] ${label}に失敗しました`, error)
    })
    if (deps.runInBackground) deps.runInBackground(task)
    else await task
  }

  /** 本人への制限の通知（A3b）。登録済みのアドレスに 24 時間に 1 通まで（notifyOnce が判定して記録する） */
  async function notifyRestricted(email: string): Promise<void> {
    if (!(await deps.otpEvents.notifyOnce(email, now()))) return
    await runDetached("制限の通知の送信", () =>
      deps.emailSender.sendNotice({ to: email, notice: { kind: "otp-locked" } })
    )
  }

  /** 送信数の監視（A3b）。実際に送った後に呼ぶ */
  async function checkSendVolume(): Promise<void> {
    const { alert, sentLast24h } = await deps.otpEvents.checkAlert(now())
    if (!alert) return
    console.warn(`[auth] 直近 24 時間のログインコードの送信が ${sentLast24h} 通になりました（しきい値 ${OTP_POLICY.alertSendsAbove} 通）`)
    const to = deps.alertEmail
    if (!to) return
    await runDetached("送信数の知らせの送信", () =>
      deps.emailSender.sendNotice({
        to,
        notice: { kind: "otp-alert", sentCount: sentLast24h, threshold: OTP_POLICY.alertSendsAbove },
      })
    )
  }

  type HookCtx = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0]

  /** パスキーの追加・削除の前に、セッションがあり作ってから 600 秒未満であることを確かめる（#61 A5 の D4） */
  async function requireFreshSession(ctx: HookCtx): Promise<{ userId: string; email: string }> {
    const session = await getSessionFromCtx(ctx)
    const email = normalizeEmail(session?.user?.email)
    if (!session?.session || !email) {
      throw new APIError("UNAUTHORIZED", { code: "UNAUTHORIZED", message: "Unauthorized" })
    }
    if (!isSessionFresh(session.session.createdAt, now())) {
      throw new APIError("FORBIDDEN", { code: "SESSION_NOT_FRESH", message: "Session is not fresh" })
    }
    return { userId: session.user.id, email }
  }

  async function countPasskeys(userId: string): Promise<number> {
    const [row] = await deps.db.select({ n: count() }).from(schema.passkeys).where(eq(schema.passkeys.userId, userId))
    return row?.n ?? 0
  }

  async function assertBelowPasskeyLimit(userId: string): Promise<void> {
    if (hasReachedPasskeyLimit(await countPasskeys(userId))) {
      badRequest("PASSKEY_LIMIT", "Too many passkeys")
    }
  }

  function passkeyChangeLimited(): never {
    throw new APIError("TOO_MANY_REQUESTS", { code: "PASSKEY_CHANGE_LIMIT", message: "Too many passkey registrations" })
  }

  /** パスキーの追加・削除の通知（応答と切り離す。送信数の監視に数える） */
  async function notifyPasskeyChange(email: string, notice: EmailNotice): Promise<void> {
    await runDetached("パスキーの通知の送信", async () => {
      await deps.otpEvents.recordPasskeyNotified(email, now())
      await checkSendVolume()
      await deps.emailSender.sendNotice({ to: email, notice })
    })
  }

  /** パスキーの API の before（#61 A5 の D4）。値を返したら、プラグインの処理を打ち切ってその値を応答にする */
  async function passkeyBefore(ctx: HookCtx): Promise<Record<string, unknown> | undefined> {
    const ip = () => clientIpKey(ctx.headers ?? new Headers())

    if (ctx.path === PASSKEY_PATHS.generateRegisterOptions) {
      const { userId, email } = await requireFreshSession(ctx)
      // WebAuthn の user.name をメールアドレスにする（プラグインは query の name を優先する。共有の端末でだれのパスキーか見分けるため）
      if (ctx.query && typeof ctx.query === "object") delete (ctx.query as Record<string, unknown>).name
      await assertBelowPasskeyLimit(userId)
      if ((await deps.otpEvents.checkPasskeyRegistration(email, ip(), now())).kind === "reject") passkeyChangeLimited()
      return undefined
    }

    if (ctx.path === PASSKEY_PATHS.verifyRegistration) {
      // セッションと fresh を先に確かめる（なければ数えない）
      const { userId, email } = await requireFreshSession(ctx)
      if (typeof ctx.body !== "object" || ctx.body === null) badRequest("INVALID_PASSKEY_RESPONSE", "Invalid body")
      const body = ctx.body as Record<string, unknown>
      const name = passkeyNameSchema.safeParse(body.name)
      if (!name.success) badRequest("INVALID_PASSKEY_NAME", "Invalid passkey name")
      await assertBelowPasskeyLimit(userId)
      if ((await deps.otpEvents.guardPasskeyRegistration(email, ip(), now())).kind === "reject") passkeyChangeLimited()
      // createSession などは受け付けない（登録の API でセッションを作らせない）
      replaceBody(ctx, { response: body.response, name: name.data })
      return undefined
    }

    if (ctx.path === PASSKEY_PATHS.deletePasskey) {
      const { userId, email } = await requireFreshSession(ctx)
      const id = (ctx.body as { id?: unknown } | null)?.id
      if (typeof id !== "string" || !id) badRequest("INVALID_PASSKEY_ID", "Invalid passkey id")
      // 本人の行だけを消す。同時の二重の削除でも、RETURNING で行が返るのは 1 回だけ（通知は 1 通）
      const deleted = await deps.db
        .delete(schema.passkeys)
        .where(and(eq(schema.passkeys.id, id), eq(schema.passkeys.userId, userId)))
        .returning({ name: schema.passkeys.name })
      if (deleted.length === 0) {
        throw new APIError("NOT_FOUND", { code: "PASSKEY_NOT_FOUND", message: "Passkey not found" })
      }
      await notifyPasskeyChange(email, { kind: "passkey-removed", passkeyName: deleted[0].name ?? undefined })
      return { status: true }
    }

    if (ctx.path === PASSKEY_PATHS.verifyAuthentication) {
      // ログイン中（10 分を過ぎたセッションでの確かめ直しなど）は、そのユーザーのパスキーだけを受け付ける。
      // プラグインは応答のパスキーの持ち主で新しいセッションを作るので、ここで止めないと別のユーザーに切り替わる
      const session = await getSessionFromCtx(ctx)
      if (session?.session) {
        const credentialId = (ctx.body as { response?: { id?: unknown } } | null)?.response?.id
        const [owner] =
          typeof credentialId === "string"
            ? await deps.db
                .select({ userId: schema.passkeys.userId })
                .from(schema.passkeys)
                .where(eq(schema.passkeys.credentialID, credentialId))
                .limit(1)
            : []
        if (!owner || owner.userId !== session.user.id) {
          throw new APIError("FORBIDDEN", { code: "PASSKEY_USER_MISMATCH", message: "Passkey belongs to another user" })
        }
      }
      return undefined
    }
    return undefined
  }

  const before = createAuthMiddleware(async (ctx) => {
    if (env.passkey && ctx.path.startsWith("/passkey/")) {
      const handled = await passkeyBefore(ctx)
      if (handled !== undefined) return handled
      return
    }

    if (ctx.path === SEND_OTP_PATH) {
      if (typeof ctx.body !== "object" || ctx.body === null) badRequest("INVALID_EMAIL", "Invalid email")
      const body = ctx.body as Record<string, unknown>
      if (body.type !== "sign-in") badRequest("INVALID_OTP_TYPE", "Invalid OTP type")
      const email = readOtpEmail(body)
      if (!email) badRequest("INVALID_EMAIL", "Invalid email")

      const headers = ctx.headers ?? new Headers()
      const ip = clientIpKey(headers)
      // 狙われたアドレス（送信 20 通・失敗 30 回。IP を問わず、登録の有無も見ない）は、対話型のチャレンジの段階（A3b）。
      // 止めずに、チャレンジ用のウィジェットの secret でだけ確かめる。本人に通知する
      const challenge = requiresChallenge(await deps.otpEvents.addressCounts(email, now()))
      if (challenge) await notifyRestricted(email)
      // アドレスに依存しない理由（Turnstile・IP の上限）は、その旨を返してよい（specs「送信の結果でアドレスの存在が分からない」）。
      // チャレンジの段階かどうかは登録の有無によらないので、TURNSTILE_CHALLENGE_REQUIRED も登録の有無を明かさない
      // Cloudflare には丸める前の訪問者の IP を渡す（/64 に丸めたキーではなく）
      const turnstileOk = await deps.verifyTurnstile({
        token: headers.get(TURNSTILE_TOKEN_HEADER),
        remoteIp: clientIpForTurnstile(headers),
        challenge,
      })
      if (!turnstileOk) {
        if (challenge) {
          throw new APIError("FORBIDDEN", { code: "TURNSTILE_CHALLENGE_REQUIRED", message: "Interactive challenge required" })
        }
        throw new APIError("FORBIDDEN", { code: "TURNSTILE_FAILED", message: "Bot check failed" })
      }
      if ((await sentFromIpToday(ip)) >= IP_LIMITS.sendPerDay) {
        throw new APIError("TOO_MANY_REQUESTS", { code: "RATE_LIMITED", message: "Too many requests" })
      }

      // アドレスに結びつく理由は、送ったときと同じ応答で黙って見送る（新しいコードも作らない）
      const silent = { success: true }
      if (deps.recipientAllowlist && !deps.recipientAllowlist.has(email)) return silent
      const decision = await deps.otpEvents.guardSend(email, ip, now())
      if (decision.kind === "silent") return silent
      // 監視は応答と切り離す（送ったときだけトランザクションが増え、見送ったときとの時間の差が広がらないように）
      await runDetached("送信数の監視", checkSendVolume)

      replaceBody(ctx, { email, type: "sign-in" })
      return
    }

    if (ctx.path === SIGN_IN_OTP_PATH) {
      if (typeof ctx.body !== "object" || ctx.body === null) badRequest("INVALID_EMAIL", "Invalid email")
      const body = ctx.body as Record<string, unknown>
      const email = readOtpEmail(body)
      if (!email) badRequest("INVALID_EMAIL", "Invalid email")
      const otp = typeof body.otp === "string" ? body.otp : ""

      // コードがない（期限切れで消えた・使った・送っていない）なら、照合として数えずに期限切れと同じ応答
      if (!(await hasLiveOtp(email))) {
        throw new APIError("BAD_REQUEST", { code: "OTP_EXPIRED", message: "OTP expired" })
      }
      const ip = clientIpKey(ctx.headers ?? new Headers())
      const decision = await deps.otpEvents.guardVerify(email, ip, now())
      if (decision.kind === "reject") {
        if (decision.reason === "locked") {
          throw new APIError("FORBIDDEN", { code: "OTP_LOCKED", message: "Too many failed attempts" })
        }
        // 1 つのコードの 3 回を超えた: Better Auth の 3 回まちがえたときと同じ応答
        throw new APIError("FORBIDDEN", { code: "TOO_MANY_ATTEMPTS", message: "Too many attempts" })
      }
      // ロックされた、または失敗が 30 回に達してチャレンジの段階に入ったら、本人に通知する（A3b）
      if (decision.locksAfter || requiresChallenge(await deps.otpEvents.addressCounts(email, now()))) {
        await notifyRestricted(email)
      }
      // name・image などは受け付けない（新しいユーザーは name ''。表示名は A4）
      replaceBody(ctx, { email, otp })
      return
    }
  })

  const after = createAuthMiddleware(async (ctx) => {
    if (ctx.path === SIGN_IN_OTP_PATH) {
      if (!ctx.context.newSession) return
      // hooks.before で正規化した本文のアドレス（照合に使ったもの）を使う
      const email = readOtpEmail(ctx.body)
      if (!email) return
      await deps.otpEvents.recordUnlocked(email, clientIpKey(ctx.headers ?? new Headers()), now())
      return
    }
    if (!env.passkey) return

    if (ctx.path === PASSKEY_PATHS.verifyRegistration) {
      // 成功したときだけ（returned がパスキーの行）。失敗は APIError
      const returned = ctx.context.returned as { userId?: unknown; name?: unknown } | undefined
      if (!returned || returned instanceof Error || typeof returned.userId !== "string") return
      const [user] = await deps.db
        .select({ email: schema.users.email })
        .from(schema.users)
        .where(eq(schema.users.id, returned.userId))
        .limit(1)
      const email = normalizeEmail(user?.email)
      if (!email) return
      await notifyPasskeyChange(email, {
        kind: "passkey-added",
        passkeyName: typeof returned.name === "string" ? returned.name : undefined,
      })
      return
    }

    if (ctx.path === PASSKEY_PATHS.verifyAuthentication) {
      // パスキーでログインしたら、コードでログインしたときと同じくロック・チャレンジの段階を解除する
      const email = normalizeEmail(ctx.context.newSession?.user?.email)
      if (!email) return
      await deps.otpEvents.recordUnlocked(email, clientIpKey(ctx.headers ?? new Headers()), now())
    }
  })

  return betterAuth({
    secret: env.secret,
    baseURL: env.baseURL,
    trustedOrigins: env.trustedOrigins,
    database: drizzleAdapter(deps.db, {
      provider: "pg",
      schema: {
        users: schema.users,
        authSessions: schema.authSessions,
        authAccounts: schema.authAccounts,
        authVerifications: schema.authVerifications,
        rateLimits: schema.rateLimits,
        passkeys: schema.passkeys,
      },
    }),
    user: { modelName: "users", fields: { emailVerified: "emailVerifiedFlag" } },
    account: { modelName: "authAccounts" },
    verification: { modelName: "authVerifications" },
    session: {
      modelName: "authSessions",
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      // パスキーの登録（プラグインの freshSessionMiddleware）に求める直近のログイン（#61 A5 の D1）。createdAt から数える
      freshAge: SESSION_FRESH_AGE_SECONDS,
      // cookieCache は使わない（ログアウト・失効をすぐ効かせる。D5）
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      modelName: "rateLimits",
      customRules: {
        [SEND_OTP_PATH]: { window: 60, max: IP_LIMITS.sendPerMinute },
        [SIGN_IN_OTP_PATH]: { window: 60, max: IP_LIMITS.verifyPerMinute },
        // セッションの取得は Cookie を読むだけ（トークンは推測できない長さ）なので数えない。
        // 画面はフォーカスのたびなどに呼ぶので、IP が取れないとき（共有のキー）に枠を使い切ると、ログインしていない扱いになる
        "/get-session": false,
        [PASSKEY_PATHS.verifyAuthentication]: { window: 60, max: PASSKEY_RATE_LIMITS.verifyAuthenticationPerMinute },
        [PASSKEY_PATHS.generateAuthenticateOptions]: {
          window: 60,
          max: PASSKEY_RATE_LIMITS.generateAuthenticateOptionsPerMinute,
        },
        [PASSKEY_PATHS.generateRegisterOptions]: { window: 60, max: PASSKEY_RATE_LIMITS.changePerMinute },
        [PASSKEY_PATHS.verifyRegistration]: { window: 60, max: PASSKEY_RATE_LIMITS.changePerMinute },
        [PASSKEY_PATHS.deletePasskey]: { window: 60, max: PASSKEY_RATE_LIMITS.changePerMinute },
      },
    },
    disabledPaths: DISABLED_PATHS,
    advanced: {
      database: { generateId: () => randomUUID() },
      ipAddress: { ipAddressHeaders: [...CLIENT_IP_HEADERS], ipv6Subnet: IPV6_SUBNET },
      ...(deps.runInBackground ? { backgroundTasks: { handler: deps.runInBackground } } : {}),
    },
    hooks: { before, after },
    plugins: [
      emailOTP({
        otpLength: 6,
        expiresIn: 300,
        allowedAttempts: 3,
        // 既定は平文。"hashed" は塩なしの SHA-256 で 6 桁はすぐ割り出せるので、鍵付きの HMAC にする（D1）
        storeOTP: { hash: createOtpHasher(env.secret) },
        async sendVerificationOTP({ email, otp, type }) {
          if (type !== "sign-in") return
          await deps.emailSender.sendOtp({ to: email, otp, type })
        },
      }),
      // パスキー（#61 A5 の D1）。有効なときだけ入れる
      ...(env.passkey
        ? [
            passkey({
              rpID: env.passkey.rpID,
              rpName: "買い物メモ",
              // 1 つだけ。trustedOrigins の Preview のホストは入れない
              origin: env.baseURL,
              authenticatorSelection: { residentKey: "required", userVerification: "required" },
              schema: { passkey: { modelName: "passkeys" } },
              // 既定どおり。パスキーだけでの登録はしない
              registration: { requireSession: true },
            }),
          ]
        : []),
      // 必ず最後。Next.js のリクエストの外（テスト）では何もしない
      nextCookies(),
    ],
  })
}

export type Auth = ReturnType<typeof createAuth>

let cached: Auth | undefined

/** 本番・開発で使う Better Auth（最初に呼んだときに作る） */
export async function getAuth(): Promise<Auth> {
  if (cached) return cached
  const [{ db }, { after }, { verifyTurnstileToken }] = await Promise.all([
    import("@/infrastructure/db/drizzle/client"),
    import("next/server"),
    import("./turnstile"),
  ])
  const env = resolveAuthEnv(process.env)
  const emailConfig = resolveEmailConfig(process.env)
  cached = createAuth({
    db,
    env,
    emailSender: createEmailSender(),
    otpEvents: new OtpEventRepository(db, env.otpEventHmacKey),
    verifyTurnstile: (input) => verifyTurnstileToken({ ...input, env }),
    recipientAllowlist: emailConfig.allowlist,
    alertEmail: emailConfig.alertEmail,
    runInBackground: (task) => {
      try {
        after(task)
      } catch {
        // リクエストの外（起動時のスクリプトなど）では待たずに流す。失敗は Better Auth がログに出す
      }
    },
  })
  return cached
}
