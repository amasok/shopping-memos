import { db } from "@/infrastructure/db/drizzle/client"
import type { DbExecutor, DbTransaction } from "@/infrastructure/db/ownership"
import type { CreateSyncOperationInput } from "../../domain/entities/SyncOperation"
import { syncRepository } from "../../infrastructure/repositories/DrizzleSyncRepository"

/** 同期ログ 1 件の中身（ID は書くときに採番する） */
export type SyncLogEntry = Omit<CreateSyncOperationInput, "id">

/**
 * 同期ログ（sync_operations）を、渡したトランザクションの中で書く。
 * 書き込みと同じトランザクションに入れて、同期ログだけが失敗したときに書き込みも戻すため（#285, #289）
 */
export async function logSyncOperations(executor: DbExecutor, entries: SyncLogEntry[]): Promise<void> {
  for (const entry of entries) {
    await syncRepository.createOperation({ id: crypto.randomUUID(), ...entry }, executor)
  }
}

/**
 * write と、その結果から作る同期ログを、1 つのトランザクションで書く。
 * tx を渡すと、そのトランザクションの中で行う（呼び出し元が、ほかの書き込みとまとめるため）。
 * 渡さなければ、新しいトランザクションを始める（db そのものは受け取らない。書き込みと同期ログが別々に確定するため）
 */
export function writeWithSyncLog<T>(
  tx: DbTransaction | undefined,
  write: (tx: DbExecutor) => Promise<T>,
  log: (result: T) => SyncLogEntry | SyncLogEntry[]
): Promise<T> {
  const run = async (tx: DbExecutor): Promise<T> => {
    const result = await write(tx)
    const entries = log(result)
    await logSyncOperations(tx, Array.isArray(entries) ? entries : [entries])
    return result
  }
  return tx ? run(tx) : db.transaction(run)
}
