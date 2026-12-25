import type { TRPCError } from "@trpc/server"

/**
 * サーバーのエラーの読み方（#388）。
 * サーバーが答えたエラーには data がある。通信の失敗と端末の中の失敗にはないので、message だけを見て、
 * サーバーが断ったと決めない（送った操作が、済んでいるかもしれない）
 */

type ErrorLike = {
  message?: unknown
  data?: { code?: unknown; httpStatus?: number } | null
  meta?: { response?: { status?: number } }
} | null | undefined

/** サーバーが返したエラーの符号（通信の失敗など、サーバーの答えでなければ null） */
export function serverErrorCode(error: unknown): string | null {
  const candidate = error as ErrorLike
  if (!candidate?.data?.code) return null
  if (candidate.data.code === "TOO_MANY_REQUESTS") return "TOO_MANY_REQUESTS"
  return typeof candidate.message === "string" ? candidate.message : null
}

/** サーバーが、この種類（TRPCError の code）のエラーを返したか */
export const isTrpcCode = (error: unknown, code: TRPCError["code"]): boolean => (error as ErrorLike)?.data?.code === code

/** tRPC の応答に入っている HTTP の状態。tRPC の形でない応答（手前の WAF など）と、応答のない失敗は undefined */
export const trpcStatusOf = (error: unknown): number | undefined => (error as ErrorLike)?.data?.httpStatus

/** 応答の HTTP の状態。応答のない失敗は undefined */
export function httpStatusOf(error: unknown): number | undefined {
  // tRPC の形でないエラーのレスポンス（request-limits.ts の 413 / 400 など）は data がないので、HTTP の状態を見る
  return trpcStatusOf(error) ?? (error as ErrorLike)?.meta?.response?.status
}

/** 通信はできているのに、同期が進まない失敗。オフラインとは数えず、同期の再試行に任せる（SyncEngine） */
export class LocalSyncError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LocalSyncError"
  }
}
