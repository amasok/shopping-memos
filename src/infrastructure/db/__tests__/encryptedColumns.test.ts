import { describe, expect, it } from "vitest"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { is } from "drizzle-orm"
import { getTableConfig, PgTable } from "drizzle-orm/pg-core"
import * as schema from "@/infrastructure/db/drizzle/schema"
import { encryptedColumnInfo } from "@/infrastructure/db/drizzle/encryptedText"

/**
 * 暗号化する列を SQL の比較・並び・生の sql に使っていないことを、ソースを読んで確かめる（#297 の design D4）。
 * 暗号文は毎回違うので、SQL で比べると黙って 0 件になる。別名の変数や table[field] は拾えないので、レビューで見る
 */

const SRC = path.resolve(import.meta.dirname, "../../..")
/** 書き戻しと、メールで引くモジュールだけは、値をプレースホルダで渡す前提で除く（段階 2・3 で足す） */
const EXCLUDED = new Set(
  ["infrastructure/crypto/backfill.ts", "infrastructure/crypto/emailLookup.ts", "infrastructure/db/drizzle/schema.ts"].map(
    (p) => path.join(SRC, p)
  )
)
/**
 * このファイルのこの列だけを除く（#306 の移行の間。切り替えの前の平文の行を `ip_hash IS NULL AND ip = <平文>` で拾うため）。
 * #306 の段階 4 で消す
 */
const TEMPORARY_EXCEPTIONS = new Set([
  "modules/identity/infrastructure/OtpEventRepository.ts: otpEvents.ip",
])
const SQL_FUNCTIONS = [
  "eq",
  "ne",
  "like",
  "ilike",
  "notLike",
  "notIlike",
  "inArray",
  "notInArray",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "asc",
  "desc",
  "orderBy",
  "groupBy",
  "selectDistinct",
  "selectDistinctOn",
]

interface EncryptedRef {
  /** ソースでの書き方（例: items.name） */
  ref: string
  table: string
  column: string
  sqlTable: string
  sqlColumn: string
}

function collectEncryptedColumns(): EncryptedRef[] {
  const refs: EncryptedRef[] = []
  for (const [exportName, value] of Object.entries(schema)) {
    if (!is(value, PgTable)) continue
    const config = getTableConfig(value)
    for (const [key, column] of Object.entries(value as unknown as Record<string, unknown>)) {
      const info = encryptedColumnInfo(column)
      if (!info) continue
      refs.push({
        ref: `${exportName}.${key}`,
        table: info.table,
        column: info.column,
        sqlTable: config.name,
        sqlColumn: (column as { name: string }).name,
      })
    }
  }
  return refs
}

function listSources(dir: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name === "__tests__" || name === "migrations" || name === "node_modules") continue
      files.push(...listSources(full))
    } else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !EXCLUDED.has(full)) {
      files.push(full)
    }
  }
  return files
}

/** 開き括弧の次から、対応する閉じ括弧までの中身 */
function balancedArgs(source: string, openIndex: number): string {
  let depth = 0
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i]
    if (ch === "(") depth++
    else if (ch === ")") {
      depth--
      if (depth === 0) return source.slice(openIndex + 1, i)
    }
  }
  return source.slice(openIndex + 1)
}

/** テンプレートの中身（${ } の入れ子を含む） */
function templateBody(source: string, backtickIndex: number): string {
  let depth = 0
  for (let i = backtickIndex + 1; i < source.length; i++) {
    const ch = source[i]
    if (ch === "\\") {
      i++
      continue
    }
    if (ch === "$" && source[i + 1] === "{") {
      depth++
      i++
    } else if (ch === "}" && depth > 0) depth--
    else if (ch === "`" && depth === 0) return source.slice(backtickIndex + 1, i)
  }
  return source.slice(backtickIndex + 1)
}

/** SQL の比較・並びの関数の引数と、sql テンプレートの中身を集める */
function sqlFragments(source: string): string[] {
  const fragments: string[] = []
  const callPattern = new RegExp(`\\b(?:${SQL_FUNCTIONS.join("|")})\\s*\\(`, "g")
  for (const match of source.matchAll(callPattern)) {
    fragments.push(balancedArgs(source, match.index + match[0].length - 1))
  }
  const sqlPattern = /\bsql(?:\s*<[^>`]*>)?\s*`/g
  for (const match of source.matchAll(sqlPattern)) {
    fragments.push(templateBody(source, match.index + match[0].length - 1))
  }
  return fragments
}

function refPattern(ref: string): RegExp {
  const [table, column] = ref.split(".")
  // schema.items.name・tx の別名なしの items.name・items .name を拾う
  return new RegExp(`\\b${table}\\s*\\.\\s*${column}\\b`)
}

describe("暗号化する列", () => {
  const encrypted = collectEncryptedColumns()

  it("schema から暗号化する列を集められる（#297 の 12 列と、#306 の認証の記録の 8 列）", () => {
    expect(encrypted.map((e) => e.ref).sort()).toEqual(
      [
        "authRecordViews.ip",
        "authRecordViews.reason",
        "loginEvents.ip",
        "loginEvents.userAgent",
        "authSessions.ipAddress",
        "authSessions.userAgent",
        "authVerifications.value",
        "groups.name",
        "items.memo",
        "items.name",
        "listItems.memo",
        "listItems.name",
        "otpEvents.ip",
        "passkeys.name",
        "shoppingLists.location",
        "shoppingLists.name",
        "syncOperations.payload",
        "tags.name",
        "users.email",
        "users.name",
      ].sort()
    )
  })

  it("暗号化する列の AAD は SQL のテーブル名と列名に合う", () => {
    for (const e of encrypted) {
      expect({ ref: e.ref, table: e.table, column: e.column }).toEqual({
        ref: e.ref,
        table: e.sqlTable,
        column: e.sqlColumn,
      })
    }
  })

  it("暗号化する列を SQL の比較に使うコードがない", () => {
    const violations: string[] = []
    for (const file of listSources(SRC)) {
      const fragments = sqlFragments(readFileSync(file, "utf8"))
      for (const e of encrypted) {
        const pattern = refPattern(e.ref)
        if (fragments.some((f) => pattern.test(f))) {
          violations.push(`${path.relative(SRC, file)}: ${e.ref}`)
        }
      }
    }
    // 除いたものが実際に使われていることも確かめる（要らなくなった除外を残さない）
    expect(violations.filter((v) => TEMPORARY_EXCEPTIONS.has(v)).sort()).toEqual([...TEMPORARY_EXCEPTIONS].sort())
    expect(violations.filter((v) => !TEMPORARY_EXCEPTIONS.has(v))).toEqual([])
  })
})

describe("ソースの確かめ方そのもの", () => {
  const has = (source: string, ref: string) => sqlFragments(source).some((f) => refPattern(ref).test(f))

  it.each([
    ["eq(items.name, x)"],
    ["and(isNull(items.groupId), eq(items.name, name))"],
    ["like(items.name, `%${q}%`)"],
    ["inArray(items.name, [...names])"],
    [".orderBy(tags.name)"],
    [".orderBy(asc(schema.tags.name))"],
    [".groupBy(items.name)"],
    ["sql`${items.name} = ${x}`"],
    ["sql<string>`lower(${items.name})`"],
    ["sql`coalesce(${sql`${items.name}`}, '')`"],
  ])("%s を見つける", (source) => {
    const ref = source.includes("tags.") ? "tags.name" : "items.name"
    expect(has(source, ref)).toBe(true)
  })

  it.each([
    [".select({ name: items.name }).from(items).where(eq(items.id, id))"],
    ["rows.filter((r) => r.name === items.nameX)"],
    ["eq(items.userId, userId)"],
  ])("%s は比較に使っていない", (source) => {
    expect(has(source, "items.name")).toBe(false)
  })
})
