import { createHash, timingSafeEqual } from "node:crypto"

/**
 * 保守用の API（/api/maintenance/*）で共通の、トークンの確かめ・本文の読み取り・応答の形
 *
 * - トークンが未設定・32 文字未満なら、どの要求も通さない。呼ぶ側は 404 を返し、API があることを知らせない
 * - 比べるのは両方の SHA-256 の値どうし（timingSafeEqual）
 * - 応答はいつも no-store
 */

const MIN_TOKEN_LENGTH = 32
const NO_STORE = { "Cache-Control": "no-store" }

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest()
}

/** 設定されたトークン（expected）と、要求の `Authorization: Bearer` のトークンが合うか */
export function hasValidToken(req: Request, expected: string | undefined): boolean {
  if (!expected || expected.length < MIN_TOKEN_LENGTH) return false
  const header = req.headers.get("authorization") ?? ""
  const match = /^Bearer (.+)$/.exec(header)
  if (!match) return false
  return timingSafeEqual(sha256(match[1]), sha256(expected))
}

/** JSON の本文。大きすぎる・JSON でないなら undefined */
export async function readJsonBody(req: Request, maxBytes: number): Promise<unknown> {
  const text = await req.text()
  if (Buffer.byteLength(text, "utf8") > maxBytes) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** 中身のない応答 */
export function emptyResponse(status: 404 | 500): Response {
  return new Response(null, { status, headers: NO_STORE })
}

export function jsonResponse(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: NO_STORE })
}
