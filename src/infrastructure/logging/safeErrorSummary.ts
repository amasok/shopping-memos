/**
 * ログに出してよいエラーの要約（#297 の design D6）
 *
 * Drizzle のクエリのエラー（DrizzleQueryError）は、メッセージに SQL と params（読んだ・書こうとした平文）を含み、
 * PostgreSQL のエラーのメッセージ・detail にも値が入ることがある（例: invalid input syntax for type integer: "…"）。
 * そのため、エラーのつながり（cause）に DB のエラーがあれば、メッセージは出さず、エラーの種類（name）と
 * SQLSTATE（5 文字のコード）だけを返す。DB のエラーがなければ、いちばん外のエラーのメッセージも返す
 */

const MAX_DEPTH = 5
const SQLSTATE = /^[0-9A-Z]{5}$/

function isDbError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const e = error as { name?: unknown; message?: unknown }
  if (e.name === "DrizzleQueryError" || e.name === "PostgresError") return true
  if ("params" in error || "query" in error) return true
  return typeof e.message === "string" && e.message.startsWith("Failed query")
}

function nextCause(error: unknown): unknown {
  return error && typeof error === "object" ? (error as { cause?: unknown }).cause : undefined
}

function chainOf(error: unknown): unknown[] {
  const chain: unknown[] = []
  let current: unknown = error
  for (let i = 0; i < MAX_DEPTH && current; i++) {
    chain.push(current)
    current = nextCause(current)
  }
  return chain
}

/** 上限の深さより奥にも cause が続く（中を見ていないので、DB のエラーがあるものとして扱う） */
function isTruncated(error: unknown): boolean {
  let current: unknown = error
  for (let i = 0; i < MAX_DEPTH && current; i++) current = nextCause(current)
  return Boolean(current)
}

function nameOf(error: unknown): string {
  if (error instanceof Error) {
    // DrizzleQueryError のように name を決めていないクラスは、クラスの名前を使う
    if ((!error.name || error.name === "Error") && error.constructor?.name) return error.constructor.name
    return error.name || "Error"
  }
  if (error && typeof error === "object") {
    const name = (error as { name?: unknown }).name
    if (typeof name === "string" && name) return name
    return "Object"
  }
  return typeof error
}

/** エラーの種類と SQLSTATE（あれば）。値・メッセージは含まない */
export function errorKind(error: unknown): string {
  const chain = chainOf(error)
  const names = chain.map(nameOf).join("/")
  const code = chain
    .map((e) => (e && typeof e === "object" ? (e as { code?: unknown }).code : undefined))
    .find((c): c is string => typeof c === "string" && SQLSTATE.test(c))
  return code ? `${names} (${code})` : names
}

/** つながりに DB のエラーがあるか */
export function hasDbError(error: unknown): boolean {
  return chainOf(error).some(isDbError) || isTruncated(error)
}

/**
 * ログに出す要約。DB のエラーを含むなら種類とコードだけ、含まないならいちばん外のメッセージも付ける
 */
export function safeErrorSummary(error: unknown): string {
  const kind = errorKind(error)
  if (hasDbError(error)) return kind
  const message = error instanceof Error ? error.message : ""
  return message ? `${kind}: ${message}` : kind
}
