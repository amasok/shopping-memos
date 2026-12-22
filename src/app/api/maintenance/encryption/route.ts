import { createHash, timingSafeEqual } from "node:crypto"
import { z } from "@/shared/schemas/z"
import { db } from "@/infrastructure/db/drizzle/client"
import {
  BACKFILL_MAX_LIMIT,
  BackfillError,
  BackfillRefusedError,
  runBackfill,
} from "@/infrastructure/crypto/backfill"
import { readE2eeStatus } from "@/modules/e2ee/infrastructure/e2eeStatus"
import { errorKind } from "@/infrastructure/logging/safeErrorSummary"

/**
 * 保守用の API（#297 の design D6）: 既存の値の書き戻しと件数の確認
 *
 * POST /api/maintenance/encryption
 *   Authorization: Bearer <MAINTENANCE_TOKEN>
 *   { "action": "encrypt" | "rekey" | "status", "limit"?: 1〜1000 }（email-hash は段階 4 で外した）
 *
 * - MAINTENANCE_TOKEN が未設定・32 文字未満なら、どの要求にも 404（API はないものとして振る舞う）
 * - トークンが違えば 404（あることを知らせない）。比べるのは両方の SHA-256 の値どうし（timingSafeEqual）
 * - トークンが合ったうえで、本文の形の誤り・知らない action・limit の範囲外は 400
 * - status には、E2EE（#299）の件数と、状態ごとの人数（e2ee）も入れる
 * - 応答は件数だけ。失敗したら中身のない 500 で、ログにはエラーの種類とテーブル・列の名前だけを出す
 *   （Drizzle のエラーのメッセージと params には読んだ平文が入るため、メッセージ・params・cause は出さない）
 *
 * 流し方は scripts/encryption-maintenance.sh と docs/operations/encryption-keys.md
 */

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const MIN_TOKEN_LENGTH = 32
/** 本文の大きさの上限（action と limit だけなので小さい） */
const MAX_BODY_BYTES = 1024

const bodySchema = z
  .object({
    action: z.enum(["encrypt", "rekey", "status"]),
    limit: z.number().int().min(1).max(BACKFILL_MAX_LIMIT).optional(),
  })
  .strict()

function notFound(): Response {
  return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } })
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest()
}

/** 設定されたトークンと、要求のトークンが合うか */
function authorized(req: Request): boolean {
  const expected = process.env.MAINTENANCE_TOKEN
  if (!expected || expected.length < MIN_TOKEN_LENGTH) return false
  const header = req.headers.get("authorization") ?? ""
  const match = /^Bearer (.+)$/.exec(header)
  if (!match) return false
  return timingSafeEqual(sha256(match[1]), sha256(expected))
}

async function readBody(req: Request): Promise<unknown> {
  const text = await req.text()
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export async function POST(req: Request): Promise<Response> {
  if (!authorized(req)) return notFound()

  const parsed = bodySchema.safeParse(await readBody(req))
  if (!parsed.success) return json(400, { error: "bad-request" })
  const { action, limit } = parsed.data

  try {
    const result = await runBackfill(db, action, { limit })
    return json(200, action === "status" ? { ...result, e2ee: await readE2eeStatus(db) } : result)
  } catch (error) {
    if (error instanceof BackfillRefusedError) {
      // 書き込みの暗号化が無効なときの encrypt など。文言に値は入らない
      return json(409, { error: "refused", message: error.message })
    }
    if (error instanceof BackfillError) {
      console.error(`[maintenance/encryption] ${action} に失敗しました: ${error.target} (${error.kind})`)
    } else {
      console.error(`[maintenance/encryption] ${action} に失敗しました: (${errorKind(error)})`)
    }
    return new Response(null, { status: 500, headers: { "Cache-Control": "no-store" } })
  }
}

/** POST 以外も、トークンの有無にかかわらず 404（API があることを知らせない） */
export function GET(): Response {
  return notFound()
}
export { GET as PUT, GET as PATCH, GET as DELETE }
