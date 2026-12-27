import { emailSchema } from "@/shared/schemas/email"
import { z } from "@/shared/schemas/z"
import { resolveAuthEnv } from "@/infrastructure/auth/env"
import { clientIpKey } from "@/infrastructure/http/clientIp"
import { db } from "@/infrastructure/db/drizzle/client"
import { errorKind } from "@/infrastructure/logging/safeErrorSummary"
import {
  AUTH_RECORD_SECTIONS,
  parseAuthRecordCursor,
  viewAuthRecords,
} from "@/modules/identity/infrastructure/authRecordReader"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { emptyResponse, hasValidToken, jsonResponse, readJsonBody } from "../maintenanceRequest"

/**
 * 不正ログインの調査用の API（#306 の design D7）: 1 人の利用者の認証の記録を復号して返す
 *
 * POST /api/maintenance/auth-records
 *   Authorization: Bearer <AUTH_INVESTIGATION_TOKEN>
 *   { "email": string, "reason": string（1〜200 文字）, "section"?: 種類, "cursor"?: nextCursor の値（section と一緒に） }
 *
 * - AUTH_INVESTIGATION_TOKEN が未設定・32 文字未満・MAINTENANCE_TOKEN と同じ値か、要求のトークンが違えば 404。
 *   書き戻しのトークン（件数だけを見られる）で、中身を見られないようにする
 * - 見たことを auth_record_views に記録してから返す。記録できなければ中身のない 500
 * - 退会した人の残っているログイン履歴も返し、その行に departed: true を付ける（#360 の D7）
 * - そのアドレスから別のアドレスに変えた人の記録も返し、その行に formerAddress: true を付ける（#462 の D7）
 * - ログには、エラーの種類と、見つからない問い合わせがあったことだけを出す（メールアドレス・理由・IP は出さない）
 *
 * 流し方は scripts/auth-investigation.sh と docs/operations/auth-investigation.md
 */

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const MAX_BODY_BYTES = 4096
const REASON_MAX_LENGTH = 200

const bodySchema = z
  .object({
    email: emailSchema,
    reason: z.string().trim().min(1).max(REASON_MAX_LENGTH),
    section: z.enum(AUTH_RECORD_SECTIONS).optional(),
    cursor: z
      .string()
      .transform((value, ctx) => {
        const cursor = parseAuthRecordCursor(value)
        if (cursor) return cursor
        ctx.addIssue({ code: "custom", message: "cursor の形が正しくありません" })
        return z.NEVER
      })
      .optional(),
  })
  .strict()
  .refine((body) => body.cursor === undefined || body.section !== undefined)

function authorized(req: Request): boolean {
  const token = process.env.AUTH_INVESTIGATION_TOKEN
  // 前後の空白だけが違う値も、同じ値として断る
  if (token?.trim() === process.env.MAINTENANCE_TOKEN?.trim()) return false
  return hasValidToken(req, token)
}

export async function POST(req: Request): Promise<Response> {
  if (!authorized(req)) return emptyResponse(404)

  const parsed = bodySchema.safeParse(await readJsonBody(req, MAX_BODY_BYTES))
  if (!parsed.success) return jsonResponse(400, { error: "bad-request" })

  try {
    const { email } = parsed.data
    const emailHash = new OtpEventRepository(db, resolveAuthEnv(process.env).otpEventHmacKey).hashEmail(email)
    const records = await viewAuthRecords(
      db,
      { ...parsed.data, emailHash, ip: clientIpKey(req.headers) },
      new Date()
    )
    if (records === null) {
      console.warn("[maintenance/auth-records] 登録のないアドレスの問い合わせがありました")
      return jsonResponse(200, { found: false })
    }
    return jsonResponse(200, { found: true, ...records })
  } catch (error) {
    console.error(`[maintenance/auth-records] 認証の記録を返せませんでした: (${errorKind(error)})`)
    return emptyResponse(500)
  }
}

/** POST 以外も、トークンの有無にかかわらず 404（API があることを知らせない） */
export function GET(): Response {
  return emptyResponse(404)
}
export { GET as PUT, GET as PATCH, GET as DELETE }
