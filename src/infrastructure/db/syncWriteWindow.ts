import { sql } from "drizzle-orm"
import { SyncWriteTimedOutError } from "./errors"
import type { DbTransaction } from "./ownership"

/**
 * sync.pull がカーソルの時刻からさかのぼる長さ（秒）。行の updated_at は書いたトランザクションの開始時刻なので、
 * これより長くかかって確定した行は、ほかの端末の pull が取りこぼし、カーソルなしで取り直すまで届かない
 */
export const PULL_LOOKBACK_SECONDS = 60

/**
 * 同期で配る行（items・tags・shopping_lists・list_items）を書くトランザクションの、時間の上限（#404）。
 * 確かめてから COMMIT が届くまでに止まっても、idleMs で接続ごと取り消されるので、
 * totalMs + idleMs を PULL_LOOKBACK_SECONDS より短くする
 */
export interface SyncWriteLimits {
  /** トランザクションが始まってから、確定してよい長さ */
  totalMs: number
  /** 1 つの SQL の長さ */
  statementMs: number
  /** 次の SQL を待つ長さ */
  idleMs: number
}

export const SYNC_WRITE_LIMITS: SyncWriteLimits = { totalMs: 45_000, statementMs: 30_000, idleMs: 10_000 }

/**
 * 同期で配る行を書く work を、時間の上限の中で流す。同期の行を書くトランザクションは、全体をこれで包む:
 * `db.transaction((tx) => withinSyncWriteWindow(tx, async () => { … }))`
 * updated_at を進めない書き込み（行の物理的な削除など）だけのトランザクションは、pull が時刻で拾うものがないので、包まなくてよい
 *
 * 上限はこのトランザクションだけに付く。確定の直前に、始まってからの時間を DB の時計で確かめ、超えていたら
 * SyncWriteTimedOutError を投げて全部を取り消す。この後に SQL を足さない
 */
export async function withinSyncWriteWindow<T>(
  tx: Pick<DbTransaction, "execute">,
  work: () => Promise<T>,
  { totalMs, statementMs, idleMs }: SyncWriteLimits = SYNC_WRITE_LIMITS
): Promise<T> {
  await tx.execute(
    sql`SELECT set_config('statement_timeout', ${`${statementMs}ms`}, true), set_config('idle_in_transaction_session_timeout', ${`${idleMs}ms`}, true)`
  )
  const result = await work()
  // now() はトランザクションの開始時刻で、行の updated_at と同じ
  const [row] = await tx.execute<{ elapsedMs: number }>(
    sql`SELECT (extract(epoch FROM clock_timestamp() - now()) * 1000)::float8 AS "elapsedMs"`
  )
  if (!(row.elapsedMs <= totalMs)) throw new SyncWriteTimedOutError()
  return result
}
