/**
 * 実 DB のテスト（*.db.test.ts）が、ファイルごとに専用の DB を使うための決まり（#386）
 *
 * 渡された DB（migration 済み）は写す元にするだけで、だれもつながない（つながっていると写せない）。
 * 写す・消すのは dbGlobalSetup.ts と dbFileSetup.ts で、この回の番号が名前に入った DB だけを消す
 */

/** 実 DB のテストが読む環境変数。どれも、ファイル専用の DB を指すように置き換える */
export const DB_URL_VARIABLES = ["DB_TEST_URL", "OWNERSHIP_DB_TEST_URL", "DATABASE_URL"] as const
type DbUrlVariable = (typeof DB_URL_VARIABLES)[number]

const LOCAL_HOSTS = ["localhost", "127.0.0.1"]
/** PostgreSQL の名前の上限は 63 バイト。番号の分を残す */
const MAX_BASE_LENGTH = 40

export interface DbTestTarget {
  /** 写す元の URL（クエリは捨てる） */
  baseUrl: string
  /** 写す元の DB の名前 */
  template: string
  /** この回に作る DB の名前の先頭。消すのは、これで始まる DB だけ */
  prefix: string
  /** 渡されていた変数。渡されていない変数は増やさない（そのテストは今までどおり飛ばす） */
  variables: DbUrlVariable[]
}

/** 実 DB のテストを流す環境でなければ null。localhost 以外と、変数どうしで違う DB は断る */
export function resolveDbTestTarget(env: Record<string, string | undefined>, runId: string): DbTestTarget | null {
  const given = [env.DB_TEST_URL, env.OWNERSHIP_DB_TEST_URL].filter((value): value is string => Boolean(value))
  if (given.length === 0) return null
  const urls = given.map((value) => {
    // エラーに URL を出さない（パスワードが入るため）
    if (!URL.canParse(value)) throw new Error("実 DB のテストの URL の形が正しくありません")
    const url = new URL(value)
    if (!LOCAL_HOSTS.includes(url.hostname)) {
      throw new Error("実 DB のテストは localhost / 127.0.0.1 の DB だけ指定できます")
    }
    // postgres.js は ?host= をホスト名より優先するので、クエリは捨てる
    url.search = ""
    url.hash = ""
    return url
  })
  if (urls.some((url) => url.href !== urls[0].href)) {
    throw new Error("DB_TEST_URL と OWNERSHIP_DB_TEST_URL には同じ DB を指定してください")
  }
  const template = urls[0].pathname.slice(1)
  if (!/^[A-Za-z0-9_-]+$/.test(template)) throw new Error("実 DB のテストの DB 名は、英数字と _ と - だけにしてください")
  return {
    baseUrl: urls[0].href,
    template,
    prefix: `${template.slice(0, MAX_BASE_LENGTH)}_f${runId}_`,
    variables: DB_URL_VARIABLES.filter((name) => name === "DATABASE_URL" || Boolean(env[name])),
  }
}

export function withDatabase(url: string, database: string): string {
  const next = new URL(url)
  next.pathname = `/${database}`
  return next.href
}

/** DB を作る・消すための接続。写す元にはつながず、どのサーバーにもある postgres につなぐ */
export async function withAdmin<T>(baseUrl: string, work: (sql: import("postgres").Sql) => Promise<T>): Promise<T> {
  const { default: postgres } = await import("postgres")
  const sql = postgres(withDatabase(baseUrl, "postgres"), { max: 1, onnotice: () => {} })
  try {
    return await work(sql)
  } finally {
    await sql.end()
  }
}

/** テストの接続（client.ts の db など）が残っていても消せるように FORCE を付ける */
export async function dropDatabase(sql: import("postgres").Sql, target: DbTestTarget, name: string): Promise<void> {
  if (!name.startsWith(target.prefix)) throw new Error("この回に作った DB ではないので消しません")
  await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
}
