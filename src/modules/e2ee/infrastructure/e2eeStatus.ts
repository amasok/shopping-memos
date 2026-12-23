import { sql } from "drizzle-orm"
import type { BackfillDb } from "@/infrastructure/crypto/backfill"
import { decryptField, ENVELOPE_SQL_PATTERN, fieldAad } from "@/infrastructure/crypto/fieldCipher"
import { currentFieldKeyring } from "@/infrastructure/crypto/keyring"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import { E2EE_COLUMNS, type E2eeRowTable } from "../domain/encryptedColumns"

/**
 * 保守用の API の status に出す、E2EE（#299）の件数と人数。値・利用者の ID は返さない。
 * `e1.` かどうかは `s1.` を解かないと分からないので、個人の行を全部読む。復号できない値は数えず
 * （列ごとの undecryptable に出る）、1 つの壊れた値で全体を止めない。そのため encryptedText を通さずに読む
 */

const SCAN_BATCH = 500

export interface E2eeColumnStatus {
  /** `<テーブル>.<列>` */
  column: string
  /** 個人の行の `e1.p` の値 */
  encrypted: number
  /** 個人の行に残る、消えたグループの鍵の `e1.g` の値（#300） */
  groupEncrypted: number
  /** 個人の行の平文の値 */
  plaintext: number
  /** `e1.` の版（鍵の世代）→ 件数 */
  versions: Record<string, number>
}

export interface E2eeStatus {
  columns: E2eeColumnStatus[]
  users: { noKeys: number; ready: number; encrypting: number; migrated: number }
  /** グループの状態ごとの件数と、そのうち鍵の入れ替えを待っている件数（#300） */
  groups: { plain: number; switching: number; encrypted: number; rotationNeeded: number }
}

/** 1 つの文を、statement_timeout を付けた短いトランザクションで流す（backfill.ts と同じ） */
async function run<T>(db: BackfillDb, query: ReturnType<typeof sql>): Promise<T[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
    return Array.from((await tx.execute(query)) as ArrayLike<T>)
  })
}

/** 個人の行の条件（リストの商品は親のリストで決める） */
function personalCondition(table: E2eeRowTable) {
  return table === "list_items"
    ? sql`list_id IN (SELECT id FROM shopping_lists WHERE group_id IS NULL)`
    : sql`group_id IS NULL`
}

async function readColumn(db: BackfillDb, table: E2eeRowTable, column: string): Promise<E2eeColumnStatus> {
  const keyring = currentFieldKeyring()
  const aad = fieldAad(table, column)
  const col = sql.identifier(column)
  const status: E2eeColumnStatus = {
    column: `${table}.${column}`,
    encrypted: 0,
    groupEncrypted: 0,
    plaintext: 0,
    versions: {},
  }
  let cursor = ""
  for (;;) {
    const rows: { id: string; value: string }[] = await run(
      db,
      sql`SELECT id, ${col} AS value FROM ${sql.identifier(table)} WHERE ${personalCondition(table)} AND ${col} ~ ${ENVELOPE_SQL_PATTERN} AND id > ${cursor} ORDER BY id LIMIT ${SCAN_BATCH}`
    )
    for (const row of rows) {
      let value: string
      try {
        value = decryptField(row.value, aad, keyring)
      } catch {
        continue
      }
      const envelope = parseE1Envelope(value)
      if (!envelope) {
        status.plaintext++
      } else if (envelope.scope === "group") {
        status.groupEncrypted++
      } else {
        status.encrypted++
        status.versions[envelope.version] = (status.versions[envelope.version] ?? 0) + 1
      }
    }
    if (rows.length < SCAN_BATCH) return status
    cursor = rows[rows.length - 1].id
  }
}

export async function readE2eeStatus(db: BackfillDb): Promise<E2eeStatus> {
  const columns: E2eeColumnStatus[] = []
  // 個人の行がある表だけを数える（グループの名前は、個人の値ではない）
  for (const table of ["items", "tags", "shopping_lists", "list_items"] as const satisfies readonly E2eeRowTable[]) {
    for (const column of E2EE_COLUMNS[table]) columns.push(await readColumn(db, table, column))
  }
  const [users] = await run<Record<keyof E2eeStatus["users"], number>>(
    db,
    // 作り直しの後で次の準備の前（auth_key_hash が NULL）は、鍵なしに数える
    sql`SELECT
      count(*) FILTER (WHERE k.auth_key_hash IS NULL)::int AS "noKeys",
      count(*) FILTER (WHERE k.auth_key_hash IS NOT NULL AND k.encryption_started_at IS NULL)::int AS "ready",
      count(*) FILTER (WHERE k.auth_key_hash IS NOT NULL AND k.encryption_started_at IS NOT NULL AND k.migrated_at IS NULL)::int AS "encrypting",
      count(*) FILTER (WHERE k.auth_key_hash IS NOT NULL AND k.migrated_at IS NOT NULL)::int AS "migrated"
      FROM users u LEFT JOIN e2ee_key_sets k ON k.user_id = u.id`
  )
  const { noKeys, ready, encrypting, migrated } = users
  const [groups] = await run<E2eeStatus["groups"]>(
    db,
    sql`SELECT
      count(*) FILTER (WHERE encryption_started_at IS NULL)::int AS "plain",
      count(*) FILTER (WHERE encryption_started_at IS NOT NULL AND migrated_at IS NULL)::int AS "switching",
      count(*) FILTER (WHERE encryption_started_at IS NOT NULL AND migrated_at IS NOT NULL)::int AS "encrypted",
      count(*) FILTER (WHERE rotation_needed_at IS NOT NULL)::int AS "rotationNeeded"
      FROM groups`
  )
  const { plain, switching, encrypted, rotationNeeded } = groups
  return {
    columns,
    users: { noKeys, ready, encrypting, migrated },
    groups: { plain, switching, encrypted, rotationNeeded },
  }
}
