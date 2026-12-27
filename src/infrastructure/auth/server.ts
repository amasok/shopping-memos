import { createHmac, hkdfSync, randomUUID } from "node:crypto"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api"
import { nextCookies } from "better-auth/next-js"
import { emailOTP } from "better-auth/plugins/email-otp"
import { passkey } from "@better-auth/passkey"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import { and, count, eq, gt, sql } from "drizzle-orm"
import * as schema from "@/infrastructure/db/drizzle/schema"
import { SESSION_FRESH_AGE_SECONDS } from "@/lib/auth/passkey"
import { exceedsPasskeyLimit } from "@/modules/identity/domain/services/passkeyPolicy"
import { purgeAuthRecordsDaily } from "@/modules/identity/infrastructure/authRecordPurge"
import { LoginEventRepository } from "@/modules/identity/infrastructure/LoginEventRepository"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { normalizeEmail } from "@/shared/schemas/email"
import { createEmailSender, resolveEmailConfig, type EmailSender } from "./email"
import { resolveAuthEnv, type AuthEnv } from "./env"
import { clientIpKey, IPV6_SUBNET, CLIENT_IP_HEADERS } from "@/infrastructure/http/clientIp"
import { encryptingAdapter } from "./encryptingAdapter"
import { emailLookupHash, findUserIdByEmail } from "@/infrastructure/crypto/emailLookup"
import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"
import { SEEN_INTERVAL_MS, recordUserSeen } from "@/modules/identity/infrastructure/repositories/userActivity"
import { passkeySlot } from "@/modules/e2ee/domain/repositories/KeySetRepository"
import { createDailyWrapPurge, lockKeySet, softDeleteWraps } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import { runWithNotices } from "@/modules/notifications/infrastructure/runWithNotices"
import { createUserNotifier } from "./userNotifier"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import { writeAuthLog } from "./safeLogger"
import { authRateLimitRules, SEND_OTP_PATH, SIGN_IN_OTP_PATH } from "./authPaths"
import { badRequest } from "./hookRequest"
import { readOtpEmail } from "./otpEmail"
import { createOtpHooks, IP_LIMITS, type TurnstileCheck } from "./otpHooks"
import { createOtpIdentifiers } from "./otpIdentifier"
import { createPasskeyHooks, type PasskeyHookContext } from "./passkeyHooks"

/**
 * Better Auth の本体（#61 A3a 2.x。change 61-a3-email-otp-login の design の D1・D3〜D5）
 *
 * 最初に使うときに作る（getAuth）。モジュールの読み込みで作ると、`next build` が環境変数の確認で落ちるため（A1 の申し送り）。
 * Auth.js（index.ts）は、置き換えが終わる 5.5 まで並べて残す
 */

type Db = PostgresJsDatabase<typeof schema>

export { SEND_OTP_PATH, SIGN_IN_OTP_PATH, IP_LIMITS }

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

export function createAuth(deps: AuthDeps) {
  const now = deps.now ?? (() => new Date())
  const { env } = deps
  /** auth_verifications.identifier に入れる値（#306 の D3） */
  const identifiers = createOtpIdentifiers(env.otpEventHmacKey)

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
          eq(schema.authVerifications.identifier, identifiers.signIn(email)),
          gt(schema.authVerifications.expiresAt, new Date())
        )
      )
      .limit(1)
    return rows.length > 0
  }

  /** その利用者の今のアドレスか（#462）。確かめられなければ false（通す側に倒さない） */
  async function isCurrentEmail(userId: string, email: string | null): Promise<boolean> {
    const emailHash = email && emailLookupHash(email)
    if (!emailHash) return false
    try {
      const rows = await deps.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(and(eq(schema.users.id, userId), eq(schema.users.emailHash, emailHash)))
      return rows.length > 0
    } catch (error) {
      console.error(`[auth] ログインしたアドレスを確かめられませんでした: ${safeErrorSummary(error)}`)
      return false
    }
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

  /** コードの送信と照合の hooks。判断は otpHooks.ts、ここでは DB とメールに結び付ける */
  const otpHooks = createOtpHooks({
    now,
    verifyTurnstile: deps.verifyTurnstile,
    otpEvents: deps.otpEvents,
    recipientAllowlist: deps.recipientAllowlist,
    hasLiveOtp,
    notifyRestricted,
    watchSendVolume: () => runDetached("送信数の監視", checkSendVolume),
  })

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

    // 値を返せば、それが応答になる
    return otpHooks.before(ctx)
  })

  const after = createAuthMiddleware(async (ctx) => {
    await otpHooks.after(ctx)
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
            // アドレスの変更（#462）と重なって、前のアドレスのコードで作られたセッションは残さない。応答は期限切れのコードと同じ
            if (ctx?.path === SIGN_IN_OTP_PATH && !(await isCurrentEmail(session.userId, readOtpEmail(ctx.body)))) {
              await deps.db.delete(schema.authSessions).where(eq(schema.authSessions.id, session.id))
              badRequest("OTP_EXPIRED", "OTP expired")
            }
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
        update: {
          // セッションの延長（使っている間、updateAge ごと）も、使った日に数える。鍵の準備を終えずに開いている人は
          // 同期しないので、ここで残さないと、セッションの行が消えた後に、使った証拠がなくなる
          after: (session) => recordUserSeen(deps.db, session.userId, now(), { minIntervalMs: SEEN_INTERVAL_MS }),
        },
      },
    },
    account: { modelName: "authAccounts" },
    verification: {
      modelName: "authVerifications",
      // 識別子（sign-in-otp-<メールアドレス>・パスキーのチャレンジ）は HMAC で持つ（#306 の D4）。
      // 標準の "hashed" は鍵のない SHA-256 で、メールアドレスを総当たりで当てられるので使わない
      storeIdentifier: { hash: async (identifier) => identifiers.hash(identifier) },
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
      customRules: authRateLimitRules(),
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
