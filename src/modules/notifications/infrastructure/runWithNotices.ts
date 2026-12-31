import { and, eq, inArray, sql, type SQL } from "drizzle-orm"
import { after } from "next/server"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { notifications, users } from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import { addAgentAction } from "../domain/agentActivity"
import type { Notice } from "../domain/notificationKinds"
import { dispatchPush, type WrittenNotice } from "./dispatchPush"

/**
 * 出来事と同じトランザクションで、お知らせを入れる（#376 の design D3）。
 * グループのロックの後、招待・申し込み・パスキーの行を書く前に呼ぶ。退会の実行が「グループ → 本人の users → 招待などの行」の
 * 順に取るので、招待などの行を先に取ると、向き合って待つ
 */
export interface NoticeWriter {
  /**
   * もういない人は飛ばす。まだ見ていない同じお知らせがあれば、日時を新しくし、件数（グループの商品への操作なら、人ごとの分も）を足す。
   * 件数を持たない前の行（#433 の前）と重なったら、足りない数を出さないよう、件数は空のままにする
   */
  add(userIds: readonly string[], notice: Notice, now: Date): Promise<void>
  /**
   * そのアドレスの利用者に入れる。いなくても、流す文も結果も同じ（登録済みかを、呼び出し側に分からせない）
   * @param condition users の行に付ける条件。合わない人には入れない
   */
  addByEmailHash(emailHash: string, notice: Notice, now: Date, condition?: SQL): Promise<void>
}

/**
 * work を 1 つのトランザクションで流す。例外で戻ったら、お知らせも残らず、プッシュも送らない。
 * コミットしたら、書いたお知らせを、応答を待たせずにプッシュで送る
 */
export async function runWithNotices<T>(
  db: Pick<DrizzleDB, "transaction" | "select" | "delete">,
  work: (tx: DbTransaction, notices: NoticeWriter) => Promise<T>
): Promise<T> {
  const written: WrittenNotice[] = []
  const result = await db.transaction((tx) => {
    const write = async (recipients: SQL | undefined, notice: Notice, now: Date) => {
      const userIds = await insertNotices(tx, recipients, notice, now)
      written.push(...userIds.map((userId) => ({ userId, kind: notice.kind, groupId: notice.groupId ?? "" })))
    }
    return work(tx, {
      async add(userIds, notice, now) {
        if (userIds.length === 0) return
        await write(inArray(users.id, [...new Set(userIds)]), notice, now)
      },
      addByEmailHash: (emailHash, notice, now, condition) =>
        write(and(eq(users.emailHash, emailHash), condition), notice, now),
    })
  })
  if (written.length > 0) pushInBackground(db, written)
  return result
}

function pushInBackground(db: Parameters<typeof dispatchPush>[0], notices: readonly WrittenNotice[]): void {
  // 応答の後に始める。登録済みの人への招待だけ応答が遅れて、登録の有無が分かることがないように
  const send = () => dispatchPush(db, notices)
  try {
    after(send)
  } catch {
    // リクエストの外では待たずに流す（失敗は dispatchPush がログに出す）
    void send()
  }
}

/**
 * 受け取る人の users の行を、入れる前に ID の順で押さえる。素の VALUES だと、まだ見ていない行があるときは users を待たずに
 * 進んで退会の実行とデッドロックし、ないときは消えた人への外部キー違反で、出来事そのものが失敗する。
 * 書けた人の ID を返す
 */
async function insertNotices(
  tx: DbTransaction,
  recipients: SQL | undefined,
  notice: Notice,
  now: Date
): Promise<string[]> {
  const { kind, groupId = "" } = notice
  const by = "by" in notice ? notice.by : undefined
  const itemCount = by?.itemCount ?? notice.itemCount ?? null
  const rows = await tx.execute<{ id: string; user_id: string; details: unknown }>(sql`
    INSERT INTO ${notifications} (id, user_id, kind, group_id, item_count, created_at)
    SELECT gen_random_uuid()::text, ${users.id}, ${kind}::text, ${groupId}::text, ${itemCount}::integer,
      ${now.toISOString()}::timestamp(3)
    FROM ${users}
    WHERE ${recipients}
    ORDER BY ${users.id}
    FOR KEY SHARE
    ON CONFLICT (user_id, kind, group_id) WHERE read_at IS NULL DO UPDATE SET
      created_at = excluded.created_at,
      item_count = notifications.item_count + excluded.item_count
    RETURNING id, user_id, details`)
  if (by && rows.length > 0) {
    // 上の文で行を押さえたので、コミットまで、ほかの操作は details を読めずに待つ（同時に足しても取りこぼさない）。
    // 内訳は人ごとに違うが、人数の多いグループでも遅くならないよう 1 文で書く
    const updates = rows.map(({ id, details }) => ({ id, details: addAgentAction(details, by) }))
    await tx.execute(sql`
      UPDATE ${notifications} SET details = updates.details
      FROM jsonb_to_recordset(${JSON.stringify(updates)}::text::jsonb) AS updates(id text, details jsonb)
      WHERE ${notifications.id} = updates.id`)
  }
  return rows.map((row) => row.user_id)
}
