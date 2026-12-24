import { APIError } from "better-auth/api"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import { isSessionFresh } from "@/lib/auth/passkey"
import { hasReachedPasskeyLimit, type PasskeyRegistrationDecision } from "@/modules/identity/domain/services/passkeyPolicy"
import { normalizeEmail } from "@/shared/schemas/email"
import { passkeyNameSchema } from "@/shared/schemas/passkey"
import type { EmailNotice } from "./email"

/**
 * パスキーの API の hooks（#61 A5。change 61-a5-passkey の design の D4）
 *
 * server.ts の createAuth が、DB とメールに結び付けた deps を渡して使う。before が値を返したら、
 * プラグインの処理を打ち切ってその値を応答にする（Better Auth の hooks.before の決まり）
 */

/** パスキーの API（route の許可リストの GET・POST と同じ） */
export const PASSKEY_PATHS = {
  generateRegisterOptions: "/passkey/generate-register-options",
  verifyRegistration: "/passkey/verify-registration",
  generateAuthenticateOptions: "/passkey/generate-authenticate-options",
  verifyAuthentication: "/passkey/verify-authentication",
  listPasskeys: "/passkey/list-user-passkeys",
  deletePasskey: "/passkey/delete-passkey",
} as const

/** hooks が読む Better Auth の ctx の一部 */
export interface PasskeyHookContext {
  path: string
  body?: unknown
  query?: unknown
  headers?: Headers
  context: { returned?: unknown; newSession?: { user?: { email?: string | null } } | null }
}

export interface PasskeySession {
  userId: string
  /** 正規化したメールアドレス（なければ null） */
  email: string | null
  createdAt: Date | string
}

export interface PasskeyHookDeps {
  now: () => Date
  /** 今のセッション（Cookie から。なければ null） */
  getSession(ctx: PasskeyHookContext): Promise<PasskeySession | null>
  clientIp(ctx: PasskeyHookContext): string
  countPasskeys(userId: string): Promise<number>
  /**
   * 登録した後に、ユーザーの lock の中で件数を数え直し、上限を超えていたら passkeyId の行を消して true を返す
   * （同時の登録で before の件数の確認をすり抜けた分を取り消す。#250）
   */
  removeIfOverLimit(userId: string, passkeyId: string): Promise<boolean>
  /** 追加のお知らせを残す（#376）。登録の行はプラグインが書くので、別のトランザクションになる */
  recordAdded(userId: string): Promise<void>
  /**
   * 本人の行だけを、そのパスキーの暗号化の鍵の包み（#299）と一緒に消し、消せた行の名前を返す（なければ null）。
   * 消せたときだけ、削除のお知らせも同じトランザクションで残す（#376）
   */
  deleteOwnPasskey(id: string, userId: string): Promise<{ name: string | null } | null>
  /** credential ID の持ち主のユーザー（なければ null） */
  passkeyOwner(credentialId: string): Promise<string | null>
  /** ユーザーの正規化したメールアドレス（なければ null） */
  userEmail(userId: string): Promise<string | null>
  checkRegistration(email: string, ip: string, now: Date): Promise<PasskeyRegistrationDecision>
  guardRegistration(email: string, ip: string, now: Date): Promise<PasskeyRegistrationDecision>
  recordUnlocked(email: string, ip: string, now: Date): Promise<void>
  /** 追加・削除の通知（応答と切り離す。送信数の監視に数える） */
  notify(email: string, notice: EmailNotice): Promise<void>
}

function badRequest(code: string, message: string): never {
  throw new APIError("BAD_REQUEST", { code, message })
}

function changeLimited(): never {
  throw new APIError("TOO_MANY_REQUESTS", { code: "PASSKEY_CHANGE_LIMIT", message: "Too many passkey registrations" })
}

/** 本文を、許したキーだけにして書き換える（hooks.before から context.body を返すと元の本文と混ざるため） */
function replaceBody(ctx: { body?: unknown }, next: Record<string, unknown>): void {
  const body = ctx.body as Record<string, unknown>
  for (const key of Object.keys(body)) delete body[key]
  Object.assign(body, next)
}

/**
 * パスキーのログインの応答（{ session, user }）から、画像の URL と email の HMAC を外す（#306 の D9）。
 * プラグインは users の行をそのまま返し、additionalFields の returned: false が効かないため。失敗の応答なら何も返さない
 */
function withoutHiddenUserFields(returned: unknown): Record<string, unknown> | undefined {
  if (!returned || typeof returned !== "object" || returned instanceof Error) return undefined
  const { user, ...rest } = returned as { user?: unknown }
  if (!user || typeof user !== "object") return undefined
  const visible: Record<string, unknown> = { ...user }
  delete visible.image
  delete visible.emailHash
  return { ...rest, user: visible }
}

export function createPasskeyHooks(deps: PasskeyHookDeps) {
  /** セッションがあり、作ってから 600 秒未満であることを確かめる */
  async function requireFreshSession(ctx: PasskeyHookContext): Promise<{ userId: string; email: string }> {
    const session = await deps.getSession(ctx)
    if (!session || !session.email) {
      throw new APIError("UNAUTHORIZED", { code: "UNAUTHORIZED", message: "Unauthorized" })
    }
    if (!isSessionFresh(session.createdAt, deps.now())) {
      throw new APIError("FORBIDDEN", { code: "SESSION_NOT_FRESH", message: "Session is not fresh" })
    }
    return { userId: session.userId, email: session.email }
  }

  async function assertBelowLimit(userId: string): Promise<void> {
    if (hasReachedPasskeyLimit(await deps.countPasskeys(userId))) badRequest("PASSKEY_LIMIT", "Too many passkeys")
  }

  async function before(ctx: PasskeyHookContext): Promise<Record<string, unknown> | undefined> {
    if (ctx.path === PASSKEY_PATHS.generateRegisterOptions) {
      const { userId, email } = await requireFreshSession(ctx)
      // WebAuthn の user.name をメールアドレスにする（プラグインは query の name を優先する。共有の端末でだれのパスキーか見分けるため）
      if (ctx.query && typeof ctx.query === "object") delete (ctx.query as Record<string, unknown>).name
      await assertBelowLimit(userId)
      // オプションの取得は数えずに確かめるだけ
      if ((await deps.checkRegistration(email, deps.clientIp(ctx), deps.now())).kind === "reject") changeLimited()
      return undefined
    }

    if (ctx.path === PASSKEY_PATHS.verifyRegistration) {
      // セッションと fresh を先に確かめる（なければ数えない）
      const { userId, email } = await requireFreshSession(ctx)
      if (typeof ctx.body !== "object" || ctx.body === null) badRequest("INVALID_PASSKEY_RESPONSE", "Invalid body")
      const body = ctx.body as Record<string, unknown>
      const name = passkeyNameSchema.safeParse(body.name)
      if (!name.success) badRequest("INVALID_PASSKEY_NAME", "Invalid passkey name")
      await assertBelowLimit(userId)
      if ((await deps.guardRegistration(email, deps.clientIp(ctx), deps.now())).kind === "reject") changeLimited()
      // createSession などは受け付けない（登録の API でセッションを作らせない）
      replaceBody(ctx, { response: body.response, name: name.data })
      return undefined
    }

    if (ctx.path === PASSKEY_PATHS.deletePasskey) {
      const { userId, email } = await requireFreshSession(ctx)
      const id = (ctx.body as { id?: unknown } | null | undefined)?.id
      if (typeof id !== "string" || !id) badRequest("INVALID_PASSKEY_ID", "Invalid passkey id")
      // 本人の行だけを消す。同時の二重の削除でも、行が返るのは 1 回だけ（通知は 1 通）。回数では止めない
      const deleted = await deps.deleteOwnPasskey(id, userId)
      if (!deleted) throw new APIError("NOT_FOUND", { code: "PASSKEY_NOT_FOUND", message: "Passkey not found" })
      await deps.notify(email, { kind: "passkey-removed", passkeyName: deleted.name ?? undefined })
      return { status: true }
    }

    if (ctx.path === PASSKEY_PATHS.verifyAuthentication) {
      // ログイン中（10 分を過ぎたセッションでの確かめ直しなど）は、そのユーザーのパスキーだけを受け付ける。
      // プラグインは応答のパスキーの持ち主で新しいセッションを作るので、ここで止めないと別のユーザーに切り替わる
      const session = await deps.getSession(ctx)
      if (session) {
        const credentialId = (ctx.body as { response?: { id?: unknown } } | null | undefined)?.response?.id
        const owner = typeof credentialId === "string" ? await deps.passkeyOwner(credentialId) : null
        if (owner !== session.userId) {
          throw new APIError("FORBIDDEN", { code: "PASSKEY_USER_MISMATCH", message: "Passkey belongs to another user" })
        }
      }
      return undefined
    }
    return undefined
  }

  /** 値を返したときは、それを応答にする */
  async function after(ctx: PasskeyHookContext): Promise<Record<string, unknown> | undefined> {
    if (ctx.path === PASSKEY_PATHS.verifyRegistration) {
      // 成功したときだけ（returned がパスキーの行）。失敗は APIError
      const returned = ctx.context.returned as { id?: unknown; userId?: unknown; name?: unknown } | null | undefined
      if (!returned || returned instanceof Error || typeof returned.userId !== "string") return
      // 同時の登録で上限を超えたら、いま登録した行を消して断る（通知も送らない）。
      // 数え直しが DB のエラーで失敗したら、行は残るので、上限より本人への通知を優先して進む
      if (typeof returned.id === "string") {
        let removed = false
        try {
          removed = await deps.removeIfOverLimit(returned.userId, returned.id)
        } catch (error) {
          console.error(`[auth] パスキーの件数の数え直しに失敗しました: ${safeErrorSummary(error)}`)
        }
        if (removed) badRequest("PASSKEY_LIMIT", "Too many passkeys")
      }
      // アドレスを読む前に残す（読めなくても、アプリの中では知らせる）。失敗しても、登録とメールは止めない
      try {
        await deps.recordAdded(returned.userId)
      } catch (error) {
        console.error(`[auth] パスキーの追加のお知らせを残せませんでした: ${safeErrorSummary(error)}`)
      }
      const email = await deps.userEmail(returned.userId)
      if (!email) return
      await deps.notify(email, {
        kind: "passkey-added",
        passkeyName: typeof returned.name === "string" ? returned.name : undefined,
      })
      return
    }

    if (ctx.path === PASSKEY_PATHS.verifyAuthentication) {
      // パスキーでログインしたら、コードでログインしたときと同じくロック・チャレンジの段階を解除する
      const email = normalizeEmail(ctx.context.newSession?.user?.email)
      if (email) await deps.recordUnlocked(email, deps.clientIp(ctx), deps.now())
      return withoutHiddenUserFields(ctx.context.returned)
    }
  }

  return { before, after }
}
