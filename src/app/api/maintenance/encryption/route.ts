import { z } from "@/shared/schemas/z"
import { db } from "@/infrastructure/db/drizzle/client"
import {
  BACKFILL_MAX_LIMIT,
  BackfillError,
  BackfillRefusedError,
  runBackfill,
} from "@/infrastructure/crypto/backfill"
import { readE2eeStatus } from "@/modules/e2ee/infrastructure/e2eeStatus"
import {
  DORMANT_DISABLED,
  DORMANT_MAX_LIMIT,
  notifyDormantUsers,
  purgeDormantUsers,
  readDormantStatus,
} from "@/modules/e2ee/application/dormantPurge"
import { dormantNoticeMailer } from "@/infrastructure/auth/dormantNoticeMail"
import { dormantPurgeConfig } from "@/infrastructure/env/switches"
import { errorKind } from "@/infrastructure/logging/safeErrorSummary"
import { emptyResponse, hasValidToken, jsonResponse, readJsonBody } from "../maintenanceRequest"

/**
 * 保守用の API（#297 の design D6）: 既存の値の書き戻しと件数の確認
 *
 * POST /api/maintenance/encryption
 *   Authorization: Bearer <MAINTENANCE_TOKEN>
 *   { "action": "encrypt" | "rekey" | "status", "limit"?: 1〜1000 }（email-hash は段階 4 で外した）
 *   { "action": "dormant-notify" | "dormant-purge", "limit"?: 1〜100 }
 *     来なくなった利用者の、暗号化されていない個人のデータを、知らせる・消す（#299 の段階 6。消したら戻せない）
 *
 * - MAINTENANCE_TOKEN が未設定・32 文字未満なら、どの要求にも 404（API はないものとして振る舞う）
 * - トークンが違えば 404（あることを知らせない）。比べるのは両方の SHA-256 の値どうし（timingSafeEqual）
 * - トークンが合ったうえで、本文の形の誤り・知らない action・limit の範囲外は 400
 * - status には、E2EE（#299）の件数と、状態ごとの人数（e2ee）・期限で消す対象の人数（dormant）も入れる
 * - 応答は件数だけ。失敗したら中身のない 500 で、ログにはエラーの種類とテーブル・列の名前だけを出す
 *   （Drizzle のエラーのメッセージと params には読んだ平文が入るため、メッセージ・params・cause は出さない）
 *
 * 流し方は scripts/encryption-maintenance.sh と docs/operations/encryption-keys.md
 */

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

/** 本文の大きさの上限（action と limit だけなので小さい） */
const MAX_BODY_BYTES = 1024

const bodySchema = z.union([
  z.strictObject({
    action: z.enum(["encrypt", "rekey", "status"]),
    limit: z.number().int().min(1).max(BACKFILL_MAX_LIMIT).optional(),
  }),
  z.strictObject({
    action: z.enum(["dormant-notify", "dormant-purge"]),
    limit: z.number().int().min(1).max(DORMANT_MAX_LIMIT).optional(),
  }),
])

function runDormant(action: "dormant-notify" | "dormant-purge", limit: number | undefined) {
  const options = { config: dormantPurgeConfig(), limit }
  if (action === "dormant-purge") return purgeDormantUsers(db, options)
  // 期限が決まっていなければ、メールの設定も読まない
  return options.config ? notifyDormantUsers(db, dormantNoticeMailer(), options) : DORMANT_DISABLED
}

export async function POST(req: Request): Promise<Response> {
  if (!hasValidToken(req, process.env.MAINTENANCE_TOKEN)) return emptyResponse(404)

  const parsed = bodySchema.safeParse(await readJsonBody(req, MAX_BODY_BYTES))
  if (!parsed.success) return jsonResponse(400, { error: "bad-request" })
  const { action, limit } = parsed.data

  try {
    if (action === "dormant-notify" || action === "dormant-purge") {
      return jsonResponse(200, { action, ...(await runDormant(action, limit)) })
    }
    const result = await runBackfill(db, action, { limit })
    if (action !== "status") return jsonResponse(200, result)
    const e2ee = await readE2eeStatus(db)
    return jsonResponse(200, { ...result, e2ee, dormant: await readDormantStatus(db, { config: dormantPurgeConfig() }) })
  } catch (error) {
    if (error instanceof BackfillRefusedError) {
      // limit の範囲外か、知らない action（ふつうは上の本文の確認で 400 になる）。文言に値は入らない
      return jsonResponse(409, { error: "refused", message: error.message })
    }
    if (error instanceof BackfillError) {
      console.error(`[maintenance/encryption] ${action} に失敗しました: ${error.target} (${error.kind})`)
    } else {
      console.error(`[maintenance/encryption] ${action} に失敗しました: (${errorKind(error)})`)
    }
    return emptyResponse(500)
  }
}

/** POST 以外も、トークンの有無にかかわらず 404（API があることを知らせない） */
export function GET(): Response {
  return emptyResponse(404)
}
export { GET as PUT, GET as PATCH, GET as DELETE }
