import type { ShoppingMemosDB } from "@/lib/db"
import { existingUserDb } from "@/lib/db/syncLock"
import { NO_GROUP_KEYS, type GroupKeyCopies, type GroupKeyStore } from "../domain/groupKeyCopy"

/** グループの鍵の記録を、ユーザーごとの DB の keyStore に置く（#300） */

export async function readGroupKeyCopies(db: ShoppingMemosDB): Promise<GroupKeyCopies> {
  const record = await db.keyStore.get("groupKeys")
  if (record?.id !== "groupKeys") return NO_GROUP_KEYS
  const { groups, isStale, joinRequests, rekeyRequests } = record
  return { groups, isStale, ...(joinRequests && { joinRequests }), ...(rekeyRequests && { rekeyRequests }) }
}

/** ほかのタブと行き違わないように、読んで変えるまでを 1 つのトランザクションでする */
export function changeGroupKeyCopies(
  db: ShoppingMemosDB,
  change: (current: GroupKeyCopies) => GroupKeyCopies
): Promise<GroupKeyCopies> {
  return db.transaction("rw", db.keyStore, async () => {
    const current = await readGroupKeyCopies(db)
    const next = change(current)
    if (next !== current) await db.keyStore.put({ ...next, id: "groupKeys" })
    return next
  })
}

/** 端末の DB がなければ（ログアウトの後など）、読み書きのために作り直さない */
export function createGroupKeyStore(openDb: () => Promise<ShoppingMemosDB | null>): GroupKeyStore {
  return {
    async read() {
      const db = await openDb()
      return db ? readGroupKeyCopies(db) : NO_GROUP_KEYS
    },
    async update(change) {
      const db = await openDb()
      return db ? changeGroupKeyCopies(db, change) : NO_GROUP_KEYS
    },
  }
}

export const userGroupKeyStore = (userId: string): GroupKeyStore => createGroupKeyStore(() => existingUserDb(userId))
