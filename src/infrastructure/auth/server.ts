import { createHmac, hkdfSync, randomUUID } from "node:crypto"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api"
import { nextCookies } from "better-auth/next-js"
import { emailOTP } from "better-auth/plugins/email-otp"
import { passkey } from "@better-auth/passkey"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import { and, count, eq, gt, sql } from "drizzle-orm"
import * as schema from "@/infrastructure/db/drizzle/schema"
import { SESSION_FRESH_AGE_SECONDS } from "@/lib/auth/passkey"
import { requiresChallenge } from "@/modules/identity/domain/services/otpAbusePolicy"
import { exceedsPasskeyLimit } from "@/modules/identity/domain/services/passkeyPolicy"
import { purgeAuthRecordsDaily } from "@/modules/identity/infrastructure/authRecordPurge"
import { LoginEventRepository } from "@/modules/identity/infrastructure/LoginEventRepository"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { normalizeEmail } from "@/shared/schemas/email"
import { createEmailSender, resolveEmailConfig, type EmailSender } from "./email"
import { resolveAuthEnv, type AuthEnv } from "./env"
import { clientIpForTurnstile, clientIpKey, IPV6_SUBNET, CLIENT_IP_HEADERS } from "./ip"
import { readOtpEmail } from "./otpEmail"
import { encryptingAdapter } from "./encryptingAdapter"
import { findUserIdByEmail } from "@/infrastructure/crypto/emailLookup"
import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"
import { recordUserSeen } from "@/modules/identity/infrastructure/repositories/userActivity"
import { passkeySlot } from "@/modules/e2ee/domain/repositories/KeySetRepository"
import { createDailyWrapPurge, lockKeySet, softDeleteWraps } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import { runWithNotices } from "@/modules/notifications/infrastructure/runWithNotices"
import { createUserNotifier } from "./userNotifier"
import { writeAuthLog } from "./safeLogger"
import { createPasskeyHooks, PASSKEY_PATHS, type PasskeyHookContext } from "./passkeyHooks"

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
/**
 * どちらのウィジェットのトークンか（#248）。対話型のチャレンジのトークンなら "challenge"（なければ非表示のウィジェット）。
 * 先に Turnstile を確かめ、通った要求だけアドレスの回数を DB で数えるため、どちらの secret で確かめるかを要求から決める。
 * 偽っても、その secret で siteverify が通らなければ断るだけ
 */
export const TURNSTILE_WIDGET_HEADER = "x-turnstile-widget"
export const TURNSTILE_WIDGET_CHALLENGE = "challenge"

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

export { PASSKEY_PATHS }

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
  /** auth_verifications.identifier に入れる値（#306 の D3） */
  const hashIdentifier = createKeyedHasher(env.otpEventHmacKey, "authVerificationIdentifier")

  /**
   * そのアドレスに期限内のコードがあるか。Better Auth は期限切れの検証の行を、ほかのリクエストのついでに全体から消すので、
   * 期限切れのコードを入れたときに「不一致」になることがある。行がなければ照合に進まず、期限切れと同じ応答にする
   * identifier は HMAC で持つ（verification.storeIdentifier と同じ関数。#306 の D4）
   */
  async function hasLiveOtp(email: string): Promise<boolean> {
    const rows = await deps.db
      .select({ id: schema.authVerifications.id })
      .from(schema.authVerifications)
      .where(
        and(
          eq(schema.authVerifications.identifier, hashIdentifier(`sign-in-otp-${email}`)),
          gt(schema.authVerifications.expiresAt, new Date())
        )
      )
      .limit(1)
    return rows.length > 0
  }

  const { runDetached, checkSendVolume, notifyUser } = createUserNotifier({ ...deps, now })
  const purgeWrapsDaily = createDailyWrapPurge(deps.db)
  const loginEvents = new LoginEventRepository(deps.db)

  /** 本人への制限の通知（A3b）。登録済みのアドレスに 24 時間に 1 通まで（notifyOnce が判定して記録する） */
  async function notifyRestricted(email: string): Promise<void> {
    if (!(await deps.otpEvents.notifyOnce(email, now()))) return
    await runDetached("制限の通知の送信", () =>
      deps.emailSender.sendNotice({ to: email, notice: { kind: "otp-locked" } })
    )
  }

  /** パスキーの API の hooks（#61 A5 の D4）。判断は passkeyHooks.ts、ここでは DB とメールに結び付ける */
  const passkeyHooks = createPasskeyHooks({
    now,
    async getSession(ctx) {
      const session = await getSessionFromCtx(ctx as unknown as Parameters<typeof getSessionFromCtx>[0])
      if (!session?.session) return null
      return { userId: session.user.id, email: normalizeEmail(session.user.email), createdAt: session.session.createdAt }
    },
    clientIp: (ctx) => clientIpKey(ctx.headers ?? new Headers()),
    async countPasskeys(userId) {
      const [row] = await deps.db.select({ n: count() }).from(schema.passkeys).where(eq(schema.passkeys.userId, userId))
      return row?.n ?? 0
    },
    async removeIfOverLimit(userId, passkeyId) {
      // ユーザーごとの advisory lock の中で数え、上限を超えていたら、いま登録した行を消す（同時の登録でも 10 件を超えない。#250）
      return deps.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`passkey-limit:${userId}`}, 0))`)
        const [row] = await tx.select({ n: count() }).from(schema.passkeys).where(eq(schema.passkeys.userId, userId))
        if (!exceedsPasskeyLimit(row?.n ?? 0)) return false
        await tx
          .delete(schema.passkeys)
          .where(and(eq(schema.passkeys.id, passkeyId), eq(schema.passkeys.userId, userId)))
        return true
      })
    },
    recordAdded: (userId) =>
      runWithNotices(deps.db, (_tx, notices) => notices.add([userId], { kind: "passkey_added" }, now())),
    async deleteOwnPasskey(id, userId) {
      const notFound = new Error("消すパスキーがありません")
      return runWithNotices(deps.db, async (tx, notices) => {
        // 鍵の組の行を先に取り、包みの追加（e2ee ルーター）と順に並べる。どちらもロックの順は 鍵の組 → パスキー
        await lockKeySet(tx, userId)
        // 退会の実行（users → パスキー）と同じ順にするため、消せるかが分かる前に入れ、消せなければ戻す
        await notices.add([userId], { kind: "passkey_removed" }, now())
        // RETURNING で、同時の二重の削除でも行が返るのは 1 回だけ
        const [row] = await tx
          .delete(schema.passkeys)
          .where(and(eq(schema.passkeys.id, id), eq(schema.passkeys.userId, userId)))
          .returning({ name: schema.passkeys.name, credentialId: schema.passkeys.credentialID })
        if (!row) throw notFound
        // そのパスキーで暗号化の鍵を開く包みも、同じトランザクションで論理削除する（#299）
        await softDeleteWraps(tx, userId, passkeySlot(row.credentialId), now())
        return { name: row.name }
      }).catch((error: unknown) => {
        if (error === notFound) return null
        throw error
      })
    },
    async passkeyOwner(credentialId) {
      const [row] = await deps.db
        .select({ userId: schema.passkeys.userId })
        .from(schema.passkeys)
        .where(eq(schema.passkeys.credentialID, credentialId))
        .limit(1)
      return row?.userId ?? null
    },
    async userEmail(userId) {
      const [user] = await deps.db
        .select({ email: schema.users.email })
        .from(schema.users)
        .where(eq(schema.users.id, userId))
        .limit(1)
      return normalizeEmail(user?.email)
    },
    checkRegistration: (email, ip, at) => deps.otpEvents.checkPasskeyRegistration(email, ip, at),
    guardRegistration: (email, ip, at) => deps.otpEvents.guardPasskeyRegistration(email, ip, at),
    recordUnlocked: (email, ip, at) => deps.otpEvents.recordUnlocked(email, ip, at),
    // 追加・削除の通知（応答と切り離す。送信数の監視に数える）
    notify: (email, notice) => notifyUser("パスキーの通知", async () => email, notice),
  })

  const before = createAuthMiddleware(async (ctx) => {
    if (env.passkey && ctx.path.startsWith("/passkey/")) {
      const handled = await passkeyHooks.before(ctx as unknown as PasskeyHookContext)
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
      // 先に Turnstile を確かめる（#248）。通らない要求（bot）では、アドレスの回数を DB で数えず、本人への通知もしない。
      // どちらの secret で確かめるかは、要求の示すウィジェットで決める（アドレスの状態は見ない）。
      // アドレスに依存しない理由（Turnstile・IP の上限）は、その旨を返してよい（specs「送信の結果でアドレスの存在が分からない」）。
      // Cloudflare には丸める前の訪問者の IP を渡す（/64 に丸めたキーではなく）
      const challengeToken = headers.get(TURNSTILE_WIDGET_HEADER) === TURNSTILE_WIDGET_CHALLENGE
      const turnstileOk = await deps.verifyTurnstile({
        token: headers.get(TURNSTILE_TOKEN_HEADER),
        remoteIp: clientIpForTurnstile(headers),
        challenge: challengeToken,
      })
      if (!turnstileOk) {
        // チャレンジのトークンが通らないときは、今までどおりチャレンジが要る旨を返す（要求だけで決まり、登録の有無を明かさない）
        if (challengeToken) {
          throw new APIError("FORBIDDEN", { code: "TURNSTILE_CHALLENGE_REQUIRED", message: "Interactive challenge required" })
        }
        throw new APIError("FORBIDDEN", { code: "TURNSTILE_FAILED", message: "Bot check failed" })
      }
      // 狙われたアドレス（送信 20 通・失敗 30 回。IP を問わず、登録の有無も見ない）は、対話型のチャレンジの段階（A3b）。
      // 止めずに、チャレンジ用のウィジェットのトークンでだけ送る。本人に通知する。
      // チャレンジの段階かどうかは登録の有無によらないので、TURNSTILE_CHALLENGE_REQUIRED も登録の有無を明かさない
      if (requiresChallenge(await deps.otpEvents.addressCounts(email, now()))) {
        await notifyRestricted(email)
        if (!challengeToken) {
          throw new APIError("FORBIDDEN", { code: "TURNSTILE_CHALLENGE_REQUIRED", message: "Interactive challenge required" })
        }
      }
      if ((await deps.otpEvents.sentFromIpLast24h(ip, now())) >= IP_LIMITS.sendPerDay) {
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
    // 値を返せば、それが応答になる
    return passkeyHooks.after(ctx as unknown as PasskeyHookContext)
  })

  return betterAuth({
    secret: env.secret,
    baseURL: env.baseURL,
    trustedOrigins: env.trustedOrigins,
    // users.email は暗号文なので、メールでの検索を HMAC（email_hash）に置き換える層で包む（#297 の D5b）
    database: encryptingAdapter(
      drizzleAdapter(deps.db, {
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
      {
        findUserIdByEmail: (email) => findUserIdByEmail(deps.db, email),
        hashRateLimitKey: createKeyedHasher(env.otpEventHmacKey, "rateLimitKey"),
      }
    ),
    user: {
      modelName: "users",
      fields: { emailVerified: "emailVerifiedFlag" },
      additionalFields: {
        // 包む層（encryptingAdapter）が書く。入力には使わず、応答にも返さない
        emailHash: { type: "string", required: false, input: false, returned: false },
        // プロフィール画像は使わない（#306 の D9）。値は 0013 の migration で消した。残っていても応答に返さない
        image: { type: "string", required: false, input: false, returned: false },
      },
    },
    databaseHooks: {
      session: {
        create: {
          // ログイン（コードでもパスキーでも）のたびに、最後に使った日時を進める（#299 の段階 6 の起点）
          after: async (session, ctx) => {
            await recordUserSeen(deps.db, session.userId, now())
            // ログイン履歴（#306 の D5）。IP と User-Agent は、作ったセッションの値を使う
            await loginEvents.record(
              { userId: session.userId, path: ctx?.path, ipAddress: session.ipAddress, userAgent: session.userAgent },
              now()
            )
            // 論理削除から 30 日たった鍵の包みの掃除（1 日に 1 回まで。応答とは切り離す）
            await runDetached("鍵の包みの掃除", () => purgeWrapsDaily(now()))
            // 期限を過ぎた認証の記録の掃除（#306 の D6）。expires_at は Better Auth が実際の時刻で書くので、now() は使わない
            await runDetached("認証の記録の掃除", () => purgeAuthRecordsDaily(deps.db, new Date()))
          },
        },
      },
    },
    account: { modelName: "authAccounts" },
    verification: {
      modelName: "authVerifications",
      // 識別子（sign-in-otp-<メールアドレス>・パスキーのチャレンジ）は HMAC で持つ（#306 の D4）。
      // 標準の "hashed" は鍵のない SHA-256 で、メールアドレスを総当たりで当てられるので使わない
      storeIdentifier: { hash: async (identifier) => hashIdentifier(identifier) },
    },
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
    // エラーのオブジェクトをそのまま出さない（DB のエラーは params に平文を持つ。#313）
    logger: { log: writeAuthLog },
    // 予期しないエラーは route（createAuthRouteHandler）に投げ、要約だけをログに出す。
    // 投げないと、better-call が logger を通さずに console.error でエラーを丸ごと出す
    onAPIError: { throw: true },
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
