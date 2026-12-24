import { and, eq, inArray, sql, type SQL } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { notifications, users } from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { Notice } from "../domain/notificationKinds"

/**
 * 出来事と同じトランザクションで、お知らせを入れる（#376 の design D3）。
 * グループのロックの後、招待・申し込み・パスキーの行を書く前に呼ぶ。退会の実行が「グループ → 本人の users → 招待などの行」の
 * 順に取るので、招待などの行を先に取ると、向き合って待つ
 */
export interface NoticeWriter {
  /** もういない人は飛ばす。まだ見ていない同じお知らせがあれば、日時だけを新しくする */
  add(userIds: readonly string[], notice: Notice, now: Date): Promise<void>
  /**
   * そのアドレスの利用者に入れる。いなくても、流す文も結果も同じ（登録済みかを、呼び出し側に分からせない）
   * @param condition users の行に付ける条件。合わない人には入れない
   */
  addByEmailHash(emailHash: string, notice: Notice, now: Date, condition?: SQL): Promise<void>
}

/**
 * work を 1 つのトランザクションで流す。例外で戻ったら、お知らせも残らない
 */
export function runWithNotices<T>(
  db: Pick<DrizzleDB, "transaction">,
  work: (tx: DbTransaction, notices: NoticeWriter) => Promise<T>
): Promise<T> {
  return db.transaction((tx) =>
    work(tx, {
      async add(userIds, notice, now) {
        if (userIds.length === 0) return
        await insertNotices(tx, inArray(users.id, [...new Set(userIds)]), notice, now)
      },
      addByEmailHash: (emailHash, notice, now, condition) =>
        insertNotices(tx, and(eq(users.emailHash, emailHash), condition), notice, now),
    })
  )
}

/**
 * 受け取る人の users の行を、入れる前に ID の順で押さえる。素の VALUES だと、まだ見ていない行があるときは users を待たずに
 * 進んで退会の実行とデッドロックし、ないときは消えた人への外部キー違反で、出来事そのものが失敗する
 */
async function insertNotices(
  tx: DbTransaction,
  recipients: SQL | undefined,
  { kind, groupId = "" }: Notice,
  now: Date
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO ${notifications} (id, user_id, kind, group_id, created_at)
    SELECT gen_random_uuid()::text, ${users.id}, ${kind}::text, ${groupId}::text, ${now.toISOString()}::timestamp(3)
    FROM ${users}
    WHERE ${recipients}
    ORDER BY ${users.id}
    FOR KEY SHARE
    ON CONFLICT (user_id, kind, group_id) WHERE read_at IS NULL DO UPDATE SET created_at = excluded.created_at`)
}
