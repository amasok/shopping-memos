import { asc, inArray, type SQL } from "drizzle-orm"
import { syncOperations } from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"

/**
 * 操作の記録を消す。グループの切り替えの完了（行から探す）と、メンバーの移行・作り直し（利用者から探す）は、
 * 同じ記録を同時に消すことがある。探す順は実行計画で変わるので、必ず ID の順にロックしてから消す（デッドロックを防ぐ）
 */
export async function deleteOperations(tx: DbTransaction, condition: SQL | undefined): Promise<void> {
  const locked = tx
    .select({ id: syncOperations.id })
    .from(syncOperations)
    .where(condition)
    .orderBy(asc(syncOperations.id))
    .for("update")
  await tx.delete(syncOperations).where(inArray(syncOperations.id, locked))
}
