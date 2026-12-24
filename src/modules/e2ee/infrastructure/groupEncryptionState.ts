import { and, asc, eq, exists, gt, inArray, isNotNull, ne, notExists, or, sql, type SQL } from "drizzle-orm"
import {
  e2eeGroupKeys,
  e2eeGroupKeyWraps,
  groupEmailInvites,
  groupJoinRequests,
  groupMembers,
  groups,
  shoppingLists,
  users,
} from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { SyncGroupState } from "@/shared/schemas/sync"
import { groupEncryptionState, type GroupEncryption } from "../domain/groupEncryption"
import { JOIN_REQUEST_TTL_MS } from "../domain/groupInvite"
import type { Reader } from "./encryptedRows"

/** グループの暗号化の状態の、同期からの読み取り（#300。design-migration.md） */

export const groupEncryptionColumns = {
  id: groups.id,
  currentKeyId: groups.currentKeyId,
  encryptionStartedAt: groups.encryptionStartedAt,
  migratedAt: groups.migratedAt,
  rotationNeededAt: groups.rotationNeededAt,
}

/** リストの属するグループの ID（ロックしない。重なりうる。個人のリスト・ないリストは入らない） */
export async function findListGroupIds(executor: Reader, listIds: readonly string[]): Promise<string[]> {
  if (listIds.length === 0) return []
  const rows = await executor
    .select({ groupId: shoppingLists.groupId })
    .from(shoppingLists)
    .where(and(inArray(shoppingLists.id, [...listIds]), isNotNull(shoppingLists.groupId)))
  return rows.flatMap(({ groupId }) => groupId ?? [])
}

/**
 * グループの行を共有でロックして読む。行を書く処理は、鍵の組の後・データの行の前に呼ぶ。
 * 切り替え・鍵の入れ替え・グループの削除は同じ行を FOR UPDATE で取るので、コミットまで状態が変わらない
 */
export async function lockGroupsForWrite(
  tx: DbTransaction,
  groupIds: readonly string[]
): Promise<Map<string, GroupEncryption>> {
  if (groupIds.length === 0) return new Map()
  const rows = await tx
    .select(groupEncryptionColumns)
    .from(groups)
    .where(inArray(groups.id, [...new Set(groupIds)]))
    .orderBy(asc(groups.id))
    .for("share")
  return new Map(rows.map((row) => [row.id, row]))
}

/** 鍵を持つ人（どれかの版の self と、今の鍵の包みがある、今のメンバー） */
export async function findKeyHolders(executor: Reader, group: GroupEncryption): Promise<Set<string>> {
  const rows = await executor
    .select({ userId: groupMembers.userId })
    .from(groupMembers)
    .innerJoin(
      e2eeGroupKeyWraps,
      and(eq(e2eeGroupKeyWraps.userId, groupMembers.userId), isNotNull(e2eeGroupKeyWraps.selfWrapped))
    )
    .innerJoin(e2eeGroupKeys, eq(e2eeGroupKeys.id, e2eeGroupKeyWraps.keyId))
    .where(
      and(
        eq(groupMembers.groupId, group.id),
        eq(e2eeGroupKeys.groupId, group.id),
        inArray(
          groupMembers.userId,
          executor
            .select({ userId: e2eeGroupKeyWraps.userId })
            .from(e2eeGroupKeyWraps)
            .where(eq(e2eeGroupKeyWraps.keyId, group.currentKeyId ?? ""))
        )
      )
    )
    .groupBy(groupMembers.userId)
  return new Set(rows.map((row) => row.userId))
}

/** 今も入っているグループの状態と、自分が承認できる申し込みの件数。行を読んだ後に読む */
export async function readGroupStates(
  executor: Reader,
  userId: string,
  now: Date
): Promise<{ group: GroupEncryption; output: SyncGroupState }[]> {
  const rows = await executor
    .select(groupEncryptionColumns)
    .from(groups)
    .innerJoin(groupMembers, and(eq(groupMembers.groupId, groups.id), eq(groupMembers.userId, userId)))
    .orderBy(asc(groups.id))
  const encryptedIds = rows.filter((row) => row.currentKeyId !== null).map((row) => row.id)
  const counts =
    encryptedIds.length > 0
      ? await countApprovableRequests(executor, userId, encryptedIds, now)
      : new Map<string, number>()
  return rows.map((group) => ({
    group,
    output: {
      id: group.id,
      state: groupEncryptionState(group),
      currentKeyId: group.currentKeyId,
      rotationNeeded: group.rotationNeededAt !== null,
      approvableRequests: counts.get(group.id) ?? 0,
    },
  }))
}

/**
 * 自分が承認できる申し込みの条件（group_join_requests と groups を結んだ問い合わせに付ける）。件数・一覧・承認・断りで共用する。
 * 承認できるのは、鍵を持つ人（どれかの版の self と、今の鍵の包みがある人）だけ
 * - 参加（join）: 自分がオーナーで、申し込んだ人のアドレスへの有効な招待があり、まだメンバーでない
 * - 渡し直し（rekey）: 申し込んだ人が、今もメンバー
 */
export function approvableRequestCondition(executor: Reader, userId: string, now: Date): SQL | undefined {
  const one = { one: sql`1` }
  const holdsCurrent = executor
    .select(one)
    .from(e2eeGroupKeyWraps)
    .where(and(eq(e2eeGroupKeyWraps.keyId, groups.currentKeyId), eq(e2eeGroupKeyWraps.userId, userId)))
  const holdsSelf = executor
    .select(one)
    .from(e2eeGroupKeyWraps)
    .innerJoin(e2eeGroupKeys, eq(e2eeGroupKeys.id, e2eeGroupKeyWraps.keyId))
    .where(
      and(
        eq(e2eeGroupKeys.groupId, groups.id),
        eq(e2eeGroupKeyWraps.userId, userId),
        isNotNull(e2eeGroupKeyWraps.selfWrapped)
      )
    )
  const ownedByMe = executor
    .select(one)
    .from(groupMembers)
    .where(and(eq(groupMembers.groupId, groups.id), eq(groupMembers.userId, userId), eq(groupMembers.role, "owner")))
  const invited = executor
    .select(one)
    .from(groupEmailInvites)
    .innerJoin(users, eq(users.emailHash, groupEmailInvites.emailHash))
    .where(
      and(
        eq(groupEmailInvites.groupId, groups.id),
        eq(users.id, groupJoinRequests.userId),
        gt(groupEmailInvites.expiresAt, now)
      )
    )
  const stillMember = executor
    .select(one)
    .from(groupMembers)
    .where(and(eq(groupMembers.groupId, groups.id), eq(groupMembers.userId, groupJoinRequests.userId)))
  return and(
    ne(groupJoinRequests.userId, userId),
    gt(groupJoinRequests.requestedAt, new Date(now.getTime() - JOIN_REQUEST_TTL_MS)),
    exists(holdsCurrent),
    exists(holdsSelf),
    or(
      and(eq(groupJoinRequests.kind, "join"), exists(ownedByMe), exists(invited), notExists(stillMember)),
      and(eq(groupJoinRequests.kind, "rekey"), exists(stillMember))
    )
  )
}

/** 自分が承認できる申し込みの、グループごとの件数 */
async function countApprovableRequests(
  executor: Reader,
  userId: string,
  groupIds: readonly string[],
  now: Date
): Promise<Map<string, number>> {
  const rows = await executor
    .select({ groupId: groups.id, count: sql<number>`count(*)::int` })
    .from(groupJoinRequests)
    .innerJoin(groups, eq(groups.id, groupJoinRequests.groupId))
    .where(and(inArray(groups.id, [...groupIds]), approvableRequestCondition(executor, userId, now)))
    .groupBy(groups.id)
  return new Map(rows.map((row) => [row.groupId, row.count]))
}
