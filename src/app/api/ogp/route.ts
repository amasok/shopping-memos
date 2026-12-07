import { REQUEST_LIMITS } from "@/shared/schemas/limits"
import type { IncomingMessage } from "http"
import { NextRequest, NextResponse } from "next/server"
import { pipeline, type Readable, type Transform } from "stream"
import zlib from "zlib"
import { requestPinned } from "./http-client"
import { decodeHtml } from "./charset"
import { parseOGP } from "./parse-ogp"
import { getClientIp, toRateLimitKey } from "@/infrastructure/rate-limit/client-ip"
import { policies } from "@/infrastructure/rate-limit/policies"
import {
  HostResolutionError,
  PrivateAddressError,
  resolvePublicAddresses,
  validateTargetUrl,
  type UrlValidationError,
} from "./ssrf"

const MAX_REDIRECTS = 5
const TIMEOUT_MS = 8000
/** 受け付ける URL の長さ（#72） */
const MAX_URL_LENGTH = REQUEST_LIMITS.ogpUrl
// OGP は <head> にあるので先頭だけ読む（メモリ・処理時間の上限）。
// YouTube は <head> にスクリプトが大量にあり、og タグが 800KB 付近に来るため、それが入る大きさにする
const MAX_BYTES = 2 * 1024 * 1024

const FETCH_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
  // 圧縮を受け付ける（identity だけを求めると応答しないサイトがある）。展開は readHead で行う
  "Accept-Encoding": "gzip, br",
}

const URL_ERROR_MESSAGES: Record<UrlValidationError, string> = {
  invalid_protocol: "Only http/https URLs are allowed",
  invalid_port: "Only ports 80 and 443 are allowed",
  credentials_not_allowed: "URLs with credentials are not allowed",
}

const CACHE_CONTROL = "public, max-age=60, s-maxage=300, stale-while-revalidate=60"

/** カードにする画像の種類（#140）。SVG はスクリプトを含みうるので入れない */
const DIRECT_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"])

/** Content-Type の `;` より前を、空白を除いて小文字で返す */
function mimeTypeOf(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase()
}

/** 画像の URL のファイル名（パーセントデコード）。ファイル名がなければドメイン */
function imageTitleOf(imageUrl: URL): string {
  const name = imageUrl.pathname.split("/").pop() ?? ""
  if (name === "") return imageUrl.hostname
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

class BlockedUrlError extends Error {}
class UpstreamError extends Error {}

function isAmazonUrl(url: URL): boolean {
  return /amazon\.|amzn\./.test(url.hostname)
}

function discard(res: IncomingMessage) {
  res.resume()
  res.destroy()
}

/**
 * リダイレクトを 1 ホップずつ自前で追従する。
 * 各ホップでスキーム・ポート・解決した全 IP を検証し、検証した IP に直接接続する。
 */
async function fetchWithValidation(
  initialUrl: URL,
  signal: AbortSignal
): Promise<{ response: IncomingMessage; finalUrl: URL }> {
  let current = initialUrl

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const urlError = validateTargetUrl(current)
    if (urlError) throw new BlockedUrlError(URL_ERROR_MESSAGES[urlError])

    const pinned = await resolvePublicAddresses(current.hostname)
    const options = { headers: FETCH_HEADERS, signal }

    let res = await requestPinned(current, pinned, options)
    // 500/503 は一時的なエラーの可能性があるため1回リトライ（同じ検証済み IP に接続）
    if (res.statusCode === 500 || res.statusCode === 503) {
      discard(res)
      res = await requestPinned(current, pinned, options)
    }

    const status = res.statusCode ?? 0
    if (status >= 300 && status < 400) {
      const location = res.headers.location
      discard(res)
      if (!location) throw new UpstreamError("Redirect without location")
      try {
        current = new URL(location, current)
      } catch {
        throw new UpstreamError("Invalid redirect location")
      }
      continue
    }
    return { response: res, finalUrl: current }
  }

  throw new UpstreamError("Too many redirects")
}

class UnsupportedEncodingError extends Error {}

/**
 * Content-Encoding に応じて展開するストリームを返す。圧縮なしは応答をそのまま返す。
 * 送っていない圧縮方式（zstd・deflate・重ねがけなど）は扱わない
 */
function decodeBody(res: IncomingMessage): Readable {
  const encoding = String(res.headers["content-encoding"] ?? "").trim().toLowerCase()
  let decoder: Transform
  if (encoding === "" || encoding === "identity") return res
  // finishFlush に SYNC_FLUSH を指定し、末尾が欠けたデータでも展開できたところまでを返す（途中で切れた応答）
  if (encoding === "gzip" || encoding === "x-gzip") {
    decoder = zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH })
  } else if (encoding === "br") {
    decoder = zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH })
  } else {
    throw new UnsupportedEncodingError(encoding)
  }

  // 応答側のエラー（切断・中断）も decoder に伝える
  pipeline(res, decoder, () => {})
  return decoder
}

/**
 * <head> までを読む。上限は展開後の大きさで数える（zip bomb 対策）。
 * 上限に達したら読むのをやめ、展開も接続も止める
 */
async function readHead(res: IncomingMessage, contentType: string): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  let body: Readable = res
  try {
    body = decodeBody(res)
    for await (const chunk of body as AsyncIterable<Buffer>) {
      const remaining = MAX_BYTES - total
      const piece = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
      chunks.push(piece)
      total += piece.byteLength
      if (total >= MAX_BYTES) break
      if (piece.includes("</head") || piece.includes("</HEAD")) break
    }
  } catch (error) {
    // 壊れた圧縮データは取得先の問題として扱う（中断はそのまま投げてタイムアウトとして返す）
    if (body !== res && !(error instanceof Error && error.name === "AbortError")) {
      throw new UpstreamError("Failed to decode response")
    }
    throw error
  } finally {
    body.destroy()
    res.destroy()
  }
  // UTF-8 固定ではなく、Content-Type と <meta> の charset でデコードする（#105。Shift_JIS・EUC-JP のページ）
  return decodeHtml(Buffer.concat(chunks), contentType)
}

/**
 * 自サイトのページからの呼び出しかを判定する（他サイトからブラウザ経由で踏み台にされるのを防ぐ）。
 * - Sec-Fetch-Site があれば same-origin / none（直接アクセス）のみ許可
 * - なければ Origin があるときは自オリジンと一致する場合のみ許可
 * - どちらも無い（ブラウザ以外のクライアント）は許可する。ヘッダーは偽装できるため、
 *   ブラウザ外からの乱用はレート制限（主に Vercel WAF）で抑える
 */
function isSameOriginRequest(request: NextRequest): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")
  if (fetchSite !== null) return fetchSite === "same-origin" || fetchSite === "none"

  const origin = request.headers.get("origin")
  if (origin !== null) return origin === request.nextUrl.origin

  return true
}

export async function GET(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Cross-origin requests are not allowed" }, { status: 403 })
  }

  // メモリで数える（ログインなしで呼べるので Redis を使わない。主な守りは WAF。#239）
  const limited = await policies.ogp.check(toRateLimitKey(getClientIp(request.headers)))
  if (!limited.ok) {
    return NextResponse.json(
      { error: "Too many requests" },
      { status: 429, headers: { "Retry-After": String(limited.retryAfterSec) } }
    )
  }

  const { searchParams } = new URL(request.url)
  const url = searchParams.get("url")

  if (!url) {
    return NextResponse.json({ error: "URL is required" }, { status: 400 })
  }

  // 長すぎる URL は解析せずに拒否する（#72）
  if (url.length > MAX_URL_LENGTH) {
    return NextResponse.json({ error: "Invalid URL" }, { status: 400 })
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    return NextResponse.json({ error: "Invalid URL" }, { status: 400 })
  }

  const urlError = validateTargetUrl(parsedUrl)
  if (urlError) {
    return NextResponse.json({ error: URL_ERROR_MESSAGES[urlError] }, { status: 400 })
  }

  // AmazonはVercelのIPをボットとして検出するためOGP取得不可（URLリンクのみ表示）
  if (isAmazonUrl(parsedUrl)) {
    return NextResponse.json({ error: "Amazon URLs are not supported" }, { status: 422 })
  }

  const signal = AbortSignal.timeout(TIMEOUT_MS)

  try {
    const { response, finalUrl } = await fetchWithValidation(parsedUrl, signal)

    const status = response.statusCode ?? 0
    if (status < 200 || status >= 300) {
      discard(response)
      return NextResponse.json({ error: "Failed to fetch URL" }, { status: 422 })
    }

    const contentType = response.headers["content-type"] ?? ""

    // 画像ファイルを直接指す URL は、本文を読まずにその画像をカードにする（#140）
    if (DIRECT_IMAGE_TYPES.has(mimeTypeOf(contentType))) {
      discard(response)
      // http の画像は表示しない（#73-4）
      if (finalUrl.protocol !== "https:") {
        return NextResponse.json({ error: "Image URL is not https" }, { status: 422 })
      }
      return NextResponse.json(
        { url, image: finalUrl.href, title: imageTitleOf(finalUrl) },
        { headers: { "Cache-Control": CACHE_CONTROL } }
      )
    }

    // Content-Typeが明示的に非HTMLの場合のみ拒否（空の場合はHTMLとして試みる）
    if (contentType !== "" && !contentType.includes("text/html")) {
      discard(response)
      return NextResponse.json({ error: "URL is not an HTML page" }, { status: 422 })
    }

    const html = await readHead(response, contentType)
    const ogpData = parseOGP(html, url, finalUrl.href)

    if (!ogpData) {
      return NextResponse.json({ error: "No OGP tags found" }, { status: 422 })
    }

    return NextResponse.json(ogpData, { headers: { "Cache-Control": CACHE_CONTROL } })
  } catch (error) {
    if (error instanceof PrivateAddressError || error instanceof HostResolutionError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    if (error instanceof BlockedUrlError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    if (error instanceof UpstreamError || error instanceof UnsupportedEncodingError) {
      return NextResponse.json({ error: "Failed to fetch URL" }, { status: 422 })
    }
    if (signal.aborted) {
      return NextResponse.json({ error: "Request timed out" }, { status: 500 })
    }
    return NextResponse.json({ error: "Failed to fetch OGP data" }, { status: 500 })
  }
}
