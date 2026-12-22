import { PgDialect } from "drizzle-orm/pg-core"
import { getTableName, type SQL } from "drizzle-orm"

const dialect = new PgDialect()

export interface RecordedQuery {
  kind: "update"
  table: string
  set?: Record<string, unknown>
  sql: string
  params: unknown[]
}

export interface FakeDbOptions {
  /** items の行。UPDATE は、WHERE のパラメータに ID が含まれる行を returning で返す */
  catalogItems?: Array<{ id: string }>
}

/**
 * drizzle のクエリビルダーを模した記録用 DB
 * 実行された where 句を SQL 文字列とパラメータに変換して記録する
 */
export function createFakeDb(options: FakeDbOptions = {}) {
  const queries: RecordedQuery[] = []

  const db = {
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: SQL) => {
          const q = dialect.sqlToQuery(where)
          const name = getTableName(table as Parameters<typeof getTableName>[0])
          queries.push({ kind: "update", table: name, set, sql: q.sql, params: q.params })
          const rows = (options.catalogItems ?? []).filter((c) => q.params.includes(c.id)).map(({ id }) => ({ id }))
          return { returning: async () => rows }
        },
      }),
    }),
  }

  return { db, queries }
}
