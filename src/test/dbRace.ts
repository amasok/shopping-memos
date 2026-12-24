import { sql } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"

/** 同時実行の実 DB のテストで、時間ではなく DB の出来事で順番を決めるための道具（#386） */

const POLL_MS = 10

interface LockWaitOptions {
  /** 見る DB。省くと、このファイルの専用の DB。自分で DB を作るテストは、その URL を渡す */
  url?: string
  timeoutMs?: number
}

/**
 * works の全部が DB のロックを待つまで待つ。固定の時間を待つ代わりに、ロックをつかんだまま処理を始めた後に呼ぶ。
 *
 * ロックを待たずに 1 つでも終わったら、すぐに失敗する（「終わるまで待つはず」の確かめを兼ねる）。
 * 数えるのは、この DB につないでいて、ほかの接続のロックを待っている接続だけ
 */
export async function waitUntilBlocked(
  works: Promise<unknown> | Promise<unknown>[],
  { url = process.env.DB_TEST_URL, timeoutMs = 10_000 }: LockWaitOptions = {}
): Promise<void> {
  if (!url) throw new Error("waitUntilBlocked は実 DB のテストでだけ使えます")
  const running = [works].flat()
  let finished = 0
  const count = () => void finished++
  for (const work of running) work.then(count, count)

  const { default: postgres } = await import("postgres")
  // テストの接続が全部ふさがっていても見られるように、別の接続を使う
  const observer = postgres(url, { max: 1, onnotice: () => {} })
  try {
    const deadline = performance.now() + timeoutMs
    for (;;) {
      const [{ waiting }] = await observer<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND backend_type = 'client backend'
          AND cardinality(pg_blocking_pids(pid)) > 0`
      if (finished > 0) throw new Error(`ロックを待つはずの処理が、待たずに終わりました（${finished} / ${running.length} 件）`)
      if (waiting >= running.length) return
      if (performance.now() > deadline) {
        throw new Error(`${timeoutMs} ミリ秒たっても、ロックを待つ接続が ${waiting} 本です（${running.length} 本になるはず）`)
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    }
  } finally {
    await observer.end()
  }
}

/** 同時に始める処理の片方を少しずつ遅らせ、いろいろな重なり方を作る。時間ではなく、DB との往復の回数で数える */
export async function afterRoundTrips(db: Pick<DrizzleDB, "execute">, count: number): Promise<void> {
  for (let i = 0; i < count; i++) await db.execute(sql`SELECT 1`)
}
