import { initTRPC, TRPCError } from "@trpc/server"
import { LOGIN_REQUIRED_MESSAGE, formatErrorShape, toClientError } from "./error-format"
import { assertExpectedUser } from "./middleware/expectedUser"
import superjson from "superjson"
import type { FetchCreateContextFnOptions } from "@trpc/server/adapters/fetch"
import { getAuth } from "@/infrastructure/auth/server"
import { SESSION_NOT_FRESH, isSessionFresh } from "@/lib/auth/passkey"
import { clientIpKey } from "@/infrastructure/http/clientIp"

/**
 * tRPCコンテキスト
 * 各リクエストで利用可能な情報を定義
 */
export interface Context {
  userId?: string
  user?: {
    id: string
    name?: string | null
    email?: string | null
  }
  /** 今のセッションの ID（プッシュの登録を結び付ける。#376）。Cookie の値（トークン）とは別のもの */
  sessionId?: string
  /** セッションを作った時刻（直近のログインを求める操作に使う。#299）。なければ直近のログインではない扱い */
  sessionCreatedAt?: Date | string
  /** 送信元 IP のキー（回数の制限に使う。IPv6 は /64 にそろえた後。#239・#388）。createCaller で作ったときは無い */
  clientIp?: string
}

/**
 * コンテキスト作成関数（API Route から呼び出される）
 *
 * Better Auth の DB のセッション（Cookie）から作る（#61 A3a 3.3。design の D5）。
 * リクエストのたびに DB のセッションを確かめるので、ログアウトや失効はすぐ効く。
 * Auth.js の Cookie は読まない（切り替えの前のセッションはログインしていない扱い）
 */
export async function createContext(opts?: Pick<FetchCreateContextFnOptions, "req">): Promise<Context> {
  if (!opts?.req) return {}
  const clientIp = clientIpKey(opts.req.headers)
  const session = await (await getAuth()).api.getSession({ headers: opts.req.headers })
  if (!session) return { clientIp }
  return {
    clientIp,
    sessionId: session.session.id,
    sessionCreatedAt: session.session.createdAt,
    userId: session.user.id,
    user: {
      id: session.user.id,
      name: session.user.name,
      email: session.user.email,
    },
  }
}

/**
 * tRPC初期化
 */
const t = initTRPC.context<Context>().create({
  transformer: superjson,
  // 本番では予期しないエラーのメッセージと stack を返さない（#135）
  errorFormatter({ shape, error }) {
    return formatErrorShape(shape, error, { isProduction: process.env.NODE_ENV === "production" })
  },
})

/**
 * ルーター作成
 */
export const router = t.router

/**
 * パブリックプロシージャ
 * 認証不要のエンドポイント用
 */
export const publicProcedure = t.procedure

/** ログインの確認と、エラーの変換 */
const loggedInProcedure = t.procedure.use(async ({ ctx, next }) => {
  if (!ctx.userId) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: LOGIN_REQUIRED_MESSAGE,
    })
  }

  const result = await next({
    ctx: {
      ...ctx,
      userId: ctx.userId, // 型を確定させる
    },
  })
  // domain・リポジトリのエラーを、端末が見分けられるエラーにする（対応は error-format.ts の表。#62 O3b・#388）
  if (!result.ok) {
    const clientError = toClientError(result.error)
    if (clientError) throw clientError
  }
  return result
})

/**
 * 認証必須プロシージャ
 * ログイン済みユーザーのみアクセス可能。入力に expectedUserId があれば、ログイン中の利用者と同じかも確かめる（#299・#388）
 */
export const protectedProcedure = loggedInProcedure.use(async ({ ctx, getRawInput, next }) => {
  let rawInput: unknown
  try {
    rawInput = await getRawInput()
  } catch {
    // 読めない入力（壊れた JSON など）は、入力を取る手続きなら、あとの入力の検証が読み直して断る。
    // ここで断ると、まとめて送られた、入力を取らない手続きまで失敗する
    return next()
  }
  assertExpectedUser(ctx.userId, rawInput)
  return next()
})

/**
 * 直近 10 分以内にログインしたセッションだけのプロシージャ（パスキーの追加・削除と同じ規則。#299）
 */
export const freshSessionProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (!isSessionFresh(ctx.sessionCreatedAt)) {
    throw new TRPCError({ code: "FORBIDDEN", message: SESSION_NOT_FRESH })
  }
  return next()
})

/**
 * ミドルウェア作成
 */
export const middleware = t.middleware
