import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import type { PgColumn } from "drizzle-orm/pg-core"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { items, itemTags, listItems, shoppingLists, tags } from "@/infrastructure/db/drizzle/schema"
import { rawEncryptedValue, readEncryptedValue } from "@/infrastructure/db/drizzle/encryptedText"
import { scopeCondition, type DbTransaction } from "@/infrastructure/db/ownership"
import { readKeySet } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import type {
  McpItemPage,
  McpItemPosition,
  McpItemQuery,
  McpItemReader,
  McpNamedRow,
} from "../domain/repositories/McpItemReader"
import type { McpTargetQuery, McpTargetReader, McpTargets } from "../domain/repositories/McpTargetReader"

/** 進行中のリストの商品を読む数。これより多いと、古いものは「進行中のリストにある」と分からない */
const MAX_ACTIVE_ENTRIES = 5000

const createdAtMicros = sql<string>`(extract(epoch from ${items.createdAt}) * 1000000)::bigint::text`

/** 日と残りに分けて足す（1 つの数を掛けると、2255 年より後と 1684 年より前で丸まり、続きが重なるか抜ける） */
function afterPosition({ at, id }: McpItemPosition) {
  const createdAt = sql`timestamp 'epoch' + ${at}::bigint / 86400000000 * interval '1 day' + ${at}::bigint % 86400000000 * interval '1 microsecond'`
  return sql`(${items.createdAt}, ${items.id}) < (${createdAt}, ${id})`
}

/** 列の暗号化を解く。1 行が読めなくても一覧の全体を落とさず、空文字にする */
function openColumn(column: PgColumn, raw: string | null): string {
  if (raw === null) return ""
  try {
    return readEncryptedValue(column, raw)
  } catch {
    return ""
  }
}

/** 個人の進行中のリストにある商品（消えたリストと、リストから外した商品は除く）。新しい順 */
async function readActiveEntries(tx: DbTransaction, userId: string, limit: number): Promise<McpNamedRow[]> {
  const entries = await tx
    .select({ id: listItems.id, name: rawEncryptedValue(listItems.name) })
    .from(listItems)
    .innerJoin(shoppingLists, eq(shoppingLists.id, listItems.listId))
    .where(
      and(
        scopeCondition(shoppingLists, { userId, groupId: null }),
        eq(shoppingLists.status, "in_progress"),
        isNull(shoppingLists.deletedAt),
        isNull(listItems.deletedAt)
      )
    )
    .orderBy(desc(listItems.createdAt), desc(listItems.id))
    .limit(limit)
  return entries.map((row) => ({ ...row, name: openColumn(listItems.name, row.name) }))
}

export class DrizzleMcpItemReader implements McpItemReader, McpTargetReader {
  constructor(private readonly db: PostgresJsDatabase<typeof schema>) {}

  readTargets(userId: string, { itemIds, tagIds, includeActiveEntries }: McpTargetQuery): Promise<McpTargets> {
    const scope = { userId, groupId: null }
    return this.db.transaction(
      async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
        const [{ now }] = (await tx.execute(sql`SELECT now() AS now`)) as unknown as [{ now: Date | string }]
        const keySet = await readKeySet(tx, userId)
        const targets: McpTargets = {
          generation: keySet?.generation ?? null,
          migrated: Boolean(keySet?.migratedAt),
          now: new Date(now),
          items: [],
          tagIds: [],
          activeEntries: [],
        }
        if (!targets.migrated) return targets

        if (itemIds.length > 0) {
          const rows = await tx
            .select({
              id: items.id,
              name: rawEncryptedValue(items.name),
              quantity: items.quantity,
              memo: rawEncryptedValue(items.memo),
            })
            .from(items)
            .where(and(inArray(items.id, [...itemIds]), scopeCondition(items, scope), isNull(items.deletedAt)))
          const links = await tx
            .select({ itemId: itemTags.itemId, tagId: itemTags.tagId })
            .from(itemTags)
            .innerJoin(tags, eq(tags.id, itemTags.tagId))
            .where(and(inArray(itemTags.itemId, [...itemIds]), scopeCondition(tags, scope), isNull(tags.deletedAt)))
            .orderBy(asc(itemTags.tagId))
          targets.items = rows.map((row) => ({
            ...row,
            name: openColumn(items.name, row.name),
            memo: row.memo === null ? null : openColumn(items.memo, row.memo),
            tagIds: links.filter(({ itemId }) => itemId === row.id).map(({ tagId }) => tagId),
          }))
        }
        if (tagIds.length > 0) {
          const rows = await tx
            .select({ id: tags.id })
            .from(tags)
            .where(and(inArray(tags.id, [...tagIds]), scopeCondition(tags, scope), isNull(tags.deletedAt)))
          targets.tagIds = rows.map(({ id }) => id)
        }
        if (includeActiveEntries) {
          const entries = await readActiveEntries(tx, userId, MAX_ACTIVE_ENTRIES + 1)
          targets.activeEntries = entries.length > MAX_ACTIVE_ENTRIES ? null : entries
        }
        return targets
      },
      { isolationLevel: "repeatable read", accessMode: "read only" }
    )
  }

  read(userId: string, query: McpItemQuery): Promise<McpItemPage> {
    const scope = { userId, groupId: null }
    // 鍵の世代と値を、同じ時点で読む（間に鍵の作り直しや移行が入っても、食い違わない）
    return this.db.transaction(
      async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
        const keySet = await readKeySet(tx, userId)
        const page = { generation: keySet?.generation ?? null, migrated: Boolean(keySet?.migratedAt) }
        if (!page.migrated) return { ...page, rows: [], tags: [], activeEntries: [] }

        const rows = await tx
          .select({
            id: items.id,
            at: createdAtMicros,
            name: rawEncryptedValue(items.name),
            quantity: items.quantity,
            memo: query.includeMemo ? rawEncryptedValue(items.memo) : sql<null>`NULL`,
            purchasedAt: items.purchasedAt,
          })
          .from(items)
          .where(
            and(
              scopeCondition(items, scope),
              isNull(items.deletedAt),
              query.includePurchased ? undefined : isNull(items.purchasedAt),
              query.after ? afterPosition(query.after) : undefined
            )
          )
          .orderBy(desc(items.createdAt), desc(items.id))
          .limit(query.limit)
        if (rows.length === 0) return { ...page, rows: [], tags: [], activeEntries: [] }

        const tagRows = await tx
          .select({ itemId: itemTags.itemId, id: tags.id, name: rawEncryptedValue(tags.name) })
          .from(itemTags)
          .innerJoin(tags, eq(tags.id, itemTags.tagId))
          .where(
            and(
              inArray(
                itemTags.itemId,
                rows.map(({ id }) => id)
              ),
              scopeCondition(tags, scope),
              isNull(tags.deletedAt)
            )
          )
          .orderBy(asc(tags.id))
        const activeEntries = await readActiveEntries(tx, userId, MAX_ACTIVE_ENTRIES)

        return {
          ...page,
          rows: rows.map(({ purchasedAt, ...row }) => ({
            ...row,
            name: openColumn(items.name, row.name),
            memo: row.memo === null ? null : openColumn(items.memo, row.memo),
            purchased: purchasedAt !== null,
          })),
          tags: tagRows.map((row) => ({ ...row, name: openColumn(tags.name, row.name) })),
          activeEntries,
        }
      },
      { isolationLevel: "repeatable read", accessMode: "read only" }
    )
  }
}
