import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"

/**
 * 予期しないエラーは、本番でもサーバーのログに残す（応答では汎用の文言にする。#135）。
 * 開発中は、意図して投げたエラーも含めて出す。
 * Drizzle のエラーはメッセージと params に平文（暗号化する前の値・読んだ値）を含むので、DB のエラーなら
 * エラーの種類と SQLSTATE だけを出し、メッセージ・params・cause は出さない（#297 の design D6）
 */
export function logTrpcError({ path, error }: { path?: string; error: { code: string } & Error }) {
  if (error.code === "INTERNAL_SERVER_ERROR" || process.env.NODE_ENV === "development") {
    console.error(`❌ tRPC failed on ${path ?? "<no-path>"} (${error.code}): ${safeErrorSummary(error)}`)
  }
}
