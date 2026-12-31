import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import type { PgColumn } from "drizzle-orm/pg-core"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { groupMembers, groups, items, itemTags, listItems, shoppingLists, tags } from "@/infrastructure/db/drizzle/schema"
import { rawEncryptedValue, readEncryptedValue } from "@/infrastructure/db/drizzle/encryptedText"
import { scopeCondition, type DbTransaction } from "@/infrastructure/db/ownership"
import type { OwnChainKey } from "@/modules/e2ee/domain/repositories/GroupKeyRepository"
import { readOwnChains } from "@/modules/e2ee/infrastructure/DrizzleGroupKeyRepository"
import { readKeySet } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import type { OwnerScope } from "@/shared/domain/ownerScope"
import type { McpGroupChain, McpGroupList, McpGroupReader } from "../domain/repositories/McpGroupReader"
import type {
  McpItemPage,
  McpItemPosition,
  McpItemQuery,
  McpItemReader,
  McpNamedRow,
} from "../domain/repositories/McpItemReader"
import type { McpTargetGroup, McpTargetQuery, McpTargetReader, McpTargets } from "../domain/repositories/McpTargetReader"
import { readUsableAgents, readUsableGroupIds } from "./usableGroup"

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

/** 使えると確かめたグループの、本人の鍵の包み。公開鍵で包まれて届いただけの鍵（sealed）は渡さない */
const toGroupChain = (groupId: string, currentKeyId: string | null, chain: readonly OwnChainKey[] = []): McpGroupChain => ({
  groupId,
  currentKeyId,
  chain: chain.map(({ keyId, version, previousWrapped, selfWrapped }) => ({ keyId, version, previousWrapped, selfWrapped })),
})

/** 本人が使えるグループの、鍵の包みと、書けるかの設定。使えなければ null */
async function readUsableGroup(tx: DbTransaction, userId: string, groupId: string): Promise<McpTargetGroup | null> {
  const agents = await readUsableAgents(tx, userId, groupId)
  if (!agents) return null
  const [group] = await tx
    .select({ currentKeyId: groups.currentKeyId, rotationNeededAt: groups.rotationNeededAt })
    .from(groups)
    .where(eq(groups.id, groupId))
  const chains = await readOwnChains(tx, userId, groupId)
  return {
    ...toGroupChain(groupId, group.currentKeyId, chains.get(groupId)),
    rotationNeeded: group.rotationNeededAt !== null,
    deleteAllowed: agents.deleteAllowedAt !== null,
  }
}

/** 選んだ範囲の進行中のリストにある商品（消えたリストと、リストから外した商品は除く）。新しい順 */
async function readActiveEntries(tx: DbTransaction, scope: OwnerScope, limit: number): Promise<McpNamedRow[]> {
  const entries = await tx
    .select({ id: listItems.id, name: rawEncryptedValue(listItems.name) })
    .from(listItems)
    .innerJoin(shoppingLists, eq(shoppingLists.id, listItems.listId))
    .where(
      and(
        scopeCondition(shoppingLists, scope),
        eq(shoppingLists.status, "in_progress"),
        isNull(shoppingLists.deletedAt),
        isNull(listItems.deletedAt)
      )
    )
    .orderBy(desc(listItems.createdAt), desc(listItems.id))
    .limit(limit)
  return entries.map((row) => ({ ...row, name: openColumn(listItems.name, row.name) }))
}

export class DrizzleMcpItemReader implements McpItemReader, McpGroupReader, McpTargetReader {
  constructor(private readonly db: PostgresJsDatabase<typeof schema>) {}

  readTargets(
    userId: string,
    { groupId, itemIds, tagIds, includeActiveEntries }: McpTargetQuery
  ): Promise<McpTargets> {
    const scope = { userId, groupId }
    return this.db.transaction(
      async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
        const [{ now }] = (await tx.execute(sql`SELECT now() AS now`)) as unknown as [{ now: Date | string }]
        const keySet = await readKeySet(tx, userId)
        const targets: McpTargets = {
          generation: keySet?.generation ?? null,
          migrated: Boolean(keySet?.migratedAt),
          now: new Date(now),
          group: null,
          items: [],
          tagIds: [],
          activeEntries: [],
        }
        if (!targets.migrated) return targets
        if (groupId !== null) {
          targets.group = await readUsableGroup(tx, userId, groupId)
          if (!targets.group) return targets
        }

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
          const entries = await readActiveEntries(tx, scope, MAX_ACTIVE_ENTRIES + 1)
          targets.activeEntries = entries.length > MAX_ACTIVE_ENTRIES ? null : entries
        }
        return targets
      },
      { isolationLevel: "repeatable read", accessMode: "read only" }
    )
  }

  readGroups(userId: string): Promise<McpGroupList> {
    return this.db.transaction(
      async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
        const keySet = await readKeySet(tx, userId)
        const list: McpGroupList = {
          generation: keySet?.generation ?? null,
          migrated: Boolean(keySet?.migratedAt),
          groups: [],
          unavailableCount: 0,
        }
        if (!list.migrated) return list

        const joined = await tx
          .select({ id: groups.id, name: rawEncryptedValue(groups.name), currentKeyId: groups.currentKeyId })
          .from(groupMembers)
          .innerJoin(groups, eq(groups.id, groupMembers.groupId))
          .where(eq(groupMembers.userId, userId))
          .orderBy(asc(groups.createdAt), asc(groups.id))
        const usableIds = await readUsableGroupIds(
          tx,
          userId,
          joined.map(({ id }) => id)
        )
        const usable = joined.filter(({ id }) => usableIds.has(id))
        list.unavailableCount = joined.length - usable.length
        if (usable.length === 0) return list

        const chains = await readOwnChains(tx, userId)
        list.groups = usable.map(({ id, name, currentKeyId }) => ({
          ...toGroupChain(id, currentKeyId, chains.get(id)),
          name: openColumn(groups.name, name),
        }))
        return list
      },
      { isolationLevel: "repeatable read", accessMode: "read only" }
    )
  }

  read(userId: string, query: McpItemQuery): Promise<McpItemPage> {
    const scope = { userId, groupId: query.groupId }
    // 鍵の世代・グループの設定と許可・値を、同じ時点で読む（間に鍵の作り直しや移行が入っても、食い違わない）
    return this.db.transaction(
      async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
        const keySet = await readKeySet(tx, userId)
        const state = { generation: keySet?.generation ?? null, migrated: Boolean(keySet?.migratedAt) }
        const nothing = { rows: [], tags: [], activeEntries: [] }
        if (!state.migrated) return { ...state, group: null, ...nothing }
        const group = query.groupId === null ? null : await readUsableGroup(tx, userId, query.groupId)
        if (query.groupId !== null && !group) return { ...state, group, ...nothing }
        const page = { ...state, group }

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
        if (rows.length === 0) return { ...page, ...nothing }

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
        const activeEntries = await readActiveEntries(tx, scope, MAX_ACTIVE_ENTRIES)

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
