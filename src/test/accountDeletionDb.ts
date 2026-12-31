import { eq, inArray, sql } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import * as schema from "@/infrastructure/db/drizzle/schema"
import type { SyncWriteLimits } from "@/infrastructure/db/syncWriteWindow"
import { executeAccountDeletion } from "@/modules/identity/infrastructure/accountDeletionExecution"
import type { GroupChoice } from "@/shared/schemas/accountDeletion"

/** 退会の実行（#360）の実 DB のテストで使う、申し込みと確かめ */

const DAY = 24 * 60 * 60 * 1000

/** 同じファイルのログインや同期のついでの掃除（環境は local）に、期限を過ぎた申し込みを実行されないように、どの環境でもない値にする */
export const TEST_ENVIRONMENT = "test-execution"

export type RowIds = { item: string; tag: string; list: string; listItem: string }

export function createAccountDeletions(db: DrizzleDB, environment = TEST_ENVIRONMENT) {
  const one = async <T,>(rows: PromiseLike<T[]>) => (await rows)[0] as T | undefined
  return {
    environment,
    /** 期限を過ぎた申し込みを置く */
    async request(
      userId: string,
      choices: GroupChoice[] = [],
      over: Partial<typeof schema.accountDeletions.$inferInsert> = {}
    ): Promise<void> {
      const now = Date.now()
      await db.insert(schema.accountDeletions).values({
        userId,
        requestedAt: new Date(now - 8 * DAY),
        executeAfter: new Date(now - DAY),
        groupChoices: choices,
        warnedGroupIds: [],
        environment,
        ...over,
      })
    },
    execute: (userId: string, now = new Date(), limits?: SyncWriteLimits) =>
      executeAccountDeletion(db, userId, { now, environment, limits }),
    requestOf: (userId: string) =>
      one(db.select().from(schema.accountDeletions).where(eq(schema.accountDeletions.userId, userId))),
    async exists(userId: string): Promise<boolean> {
      return (await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId))).length > 0
    },
    groupOf: (groupId: string) => one(db.select().from(schema.groups).where(eq(schema.groups.id, groupId))),
    /** 利用者 ID → 役割 */
    async rolesOf(groupId: string): Promise<Record<string, string>> {
      const rows = await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, groupId))
      return Object.fromEntries(rows.map((row) => [row.userId, row.role]))
    },
    /** fixture.rows の 4 件。消えた行は undefined */
    async read(ids: RowIds) {
      return {
        item: await one(db.select().from(schema.items).where(eq(schema.items.id, ids.item))),
        tag: await one(db.select().from(schema.tags).where(eq(schema.tags.id, ids.tag))),
        list: await one(db.select().from(schema.shoppingLists).where(eq(schema.shoppingLists.id, ids.list))),
        listItem: await one(db.select().from(schema.listItems).where(eq(schema.listItems.id, ids.listItem))),
      }
    },
    /** listId のリストに、userId が足した商品 */
    async addListItem(userId: string, listId: string, groupId: string | null, name = "卵"): Promise<string> {
      const id = crypto.randomUUID()
      await db.insert(schema.listItems).values({ id, listId, userId, groupId, name, quantity: 3, checked: true })
      return id
    },
    listItem: (id: string) => one(db.select().from(schema.listItems).where(eq(schema.listItems.id, id))),
    /** この利用者を users から消すときだけ、DB のエラーにする */
    async failingDelete(userId: string, work: () => Promise<void>): Promise<void> {
      const name = `fail_delete_${userId.replaceAll("-", "")}`
      await db.execute(
        sql.raw(`
          CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
          CREATE TRIGGER ${name} BEFORE DELETE ON users FOR EACH ROW
            WHEN (OLD.id = '${userId}') EXECUTE FUNCTION ${name}();`)
      )
      try {
        await work()
      } finally {
        await db.execute(sql.raw(`DROP TRIGGER ${name} ON users; DROP FUNCTION ${name}();`))
      }
    },
    async removeLoginEvents(emailHashes: string[]): Promise<void> {
      if (emailHashes.length === 0) return
      await db.delete(schema.loginEvents).where(inArray(schema.loginEvents.emailHash, emailHashes))
    },
  }
}
