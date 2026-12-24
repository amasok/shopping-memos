import { and, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm"
import {
  e2eeGroupKeys,
  e2eeGroupKeyWraps,
  groupMembers,
  groupQrInvites,
  groups,
  items,
  listItems,
  shoppingLists,
  tags,
} from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import { E2EE_ERRORS, parseE1Envelope } from "@/shared/schemas/e2ee"
import { E2eeError } from "../application/services/keySetGuards"
import type { E2eeRowTable } from "../domain/encryptedColumns"
import type { GroupEncryption } from "../domain/groupEncryption"
import { clearInvitesAndRequests } from "./DrizzleGroupInviteRepository"
import { reopenMigration } from "./DrizzleKeySetRepository"
import { scanPlaintext } from "./encryptedRows"
import { deleteGroupOperations, groupCondition } from "./groupRows"
import { findPlaintextRows } from "./personalRows"

/**
 * 切り替えの始まったグループの、メンバーが抜けたとき・グループを消したときの DB の処理（#300。design.md の D5・D7）。
 * どれも「鍵の組（ID の順）→ グループの行（FOR UPDATE）」のロックの後に呼ぶ
 */

/** 鍵を持つ人（どれかの版の self と、今の鍵の包みがある、今のメンバー） */
export async function findKeyHolders(tx: DbTransaction, group: GroupEncryption): Promise<Set<string>> {
  const rows = await tx
    .selectDistinct({ userId: groupMembers.userId })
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
          tx
            .select({ userId: e2eeGroupKeyWraps.userId })
            .from(e2eeGroupKeyWraps)
            .where(eq(e2eeGroupKeyWraps.keyId, group.currentKeyId ?? ""))
        )
      )
    )
  return new Set(rows.map((row) => row.userId))
}

/** 今の鍵が届いている人（今の鍵の包みが、self か sealed のどちらかである、今のメンバー） */
async function findCurrentWrapOwners(tx: DbTransaction, group: GroupEncryption): Promise<Set<string>> {
  const rows = await tx
    .select({ userId: groupMembers.userId })
    .from(groupMembers)
    .innerJoin(e2eeGroupKeyWraps, eq(e2eeGroupKeyWraps.userId, groupMembers.userId))
    .where(and(eq(groupMembers.groupId, group.id), eq(e2eeGroupKeyWraps.keyId, group.currentKeyId ?? "")))
  return new Set(rows.map((row) => row.userId))
}

/**
 * メンバーを外し、その人の包み・申し込み・招待と、有効な QR を消して、鍵の入れ替えを待つ。
 * ほかにメンバーがいる間、鍵を持つ最後の人は外せない（グループのデータが二度と読めなくなるため）
 * @param allowLastKeyHolder 最後の人でも外す。残る人に知らせてから実行する退会だけで使う（#360 の design D5）
 */
export async function expelMember(
  tx: DbTransaction,
  group: GroupEncryption,
  memberIds: readonly string[],
  userId: string,
  now: Date,
  { allowLastKeyHolder = false }: { allowLastKeyHolder?: boolean } = {}
): Promise<void> {
  if (!memberIds.includes(userId)) return
  if (!allowLastKeyHolder) {
    const holders = await findKeyHolders(tx, group)
    if (holders.has(userId) && holders.size === 1 && memberIds.length > 1) {
      throw new E2eeError(E2EE_ERRORS.groupLastKeyHolder)
    }
  }
  await clearInvitesAndRequests(tx, group.id, userId)
  await tx.delete(groupQrInvites).where(eq(groupQrInvites.groupId, group.id))
  await tx
    .delete(e2eeGroupKeyWraps)
    .where(
      and(
        eq(e2eeGroupKeyWraps.userId, userId),
        inArray(
          e2eeGroupKeyWraps.keyId,
          tx.select({ id: e2eeGroupKeys.id }).from(e2eeGroupKeys).where(eq(e2eeGroupKeys.groupId, group.id))
        )
      )
    )
  await tx.delete(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, userId)))
  await tx.update(groups).set({ rotationNeededAt: now }).where(eq(groups.id, group.id))
}

const isGroupValue = (value: string) => parseE1Envelope(value)?.scope === "group"

/** グループの行のうち、`e1.g` の値を含むものの ID */
async function findEncryptedRowIds(tx: DbTransaction, groupId: string, table: E2eeRowTable): Promise<string[]> {
  // scanPlaintext は、条件に合う値のある行を返す
  const rows = await scanPlaintext(tx, table, groupCondition(tx, table, groupId), isGroupValue, Infinity)
  return rows.map((row) => row.id)
}

export interface ReleaseOptions {
  /** オーナーが鍵を持たず、読めなくなる行があっても進める */
  confirmDataLoss: boolean
  /**
   * 自分の作った行を受け取る人。
   * - key-holders（既定）: 鍵を持つ人だけ。開けるか分からない人の分は、オーナーが預かる
   * - wrap-owners: 今の鍵が届いている人も。オーナーが続けて消える退会で使う（#360 の design D4）
   */
  recipients?: "key-holders" | "wrap-owners"
}

/**
 * グループの行を、個人の行にする。値は `e1.g` のまま残す（鍵と包みも残すので、受け取った人はそのまま読める）。
 * 受け取るのは、作った人が今もメンバーで鍵を持つ（recipients）ならその人、そうでなければオーナー。
 * オーナーが鍵を持たないときは confirmDataLoss が要り、オーナーに移す `e1.g` の行は論理削除する。
 * 持ち主・メンバーの鍵の組は、呼ぶ側が全部ロックしておく
 */
export async function releaseGroupRows(
  tx: DbTransaction,
  group: GroupEncryption,
  ownerId: string,
  { confirmDataLoss, recipients: receivers = "key-holders" }: ReleaseOptions
): Promise<void> {
  const holders = await findKeyHolders(tx, group)
  const ownerReads = holders.has(ownerId)
  if (!ownerReads && !confirmDataLoss) throw new E2eeError(E2EE_ERRORS.groupDeleteLosesData)

  // 切り替え中は、平文の中身を持つ操作の記録が残っている。だれの操作でも、行がグループのものであるうちに消す
  if (!group.migratedAt) await deleteGroupOperations(tx, group.id)

  // 読める人のいない行。行がグループのものであるうちに探す
  const unreadable: Record<E2eeRowTable, string[]> = { items: [], tags: [], shopping_lists: [], list_items: [] }
  if (!ownerReads) {
    for (const table of ["items", "tags", "shopping_lists", "list_items"] as const) {
      unreadable[table] = await findEncryptedRowIds(tx, group.id, table)
    }
  }

  const personal = { groupId: null, updatedAt: sql`now()` }
  const recipients = new Set<string>()
  const keepers = [...(receivers === "wrap-owners" ? await findCurrentWrapOwners(tx, group) : holders)]
  const movesToOwner = (table: typeof items | typeof tags | typeof shoppingLists) =>
    or(isNull(table.userId), notInArray(table.userId, keepers))
  const recipientOf = (table: typeof items | typeof tags | typeof shoppingLists) =>
    sql`CASE WHEN ${movesToOwner(table)} THEN ${ownerId} ELSE ${table.userId} END`

  // 持ち主を替えた後に、オーナーのものになった読めない行だけを消すので、消す行は「持ち主がオーナー」で絞れる
  const lists = await tx
    .update(shoppingLists)
    .set({ ...personal, userId: recipientOf(shoppingLists) })
    .where(eq(shoppingLists.groupId, group.id))
    .returning({ id: shoppingLists.id, userId: shoppingLists.userId })
  const movedTags = await tx
    .update(tags)
    .set({ ...personal, userId: recipientOf(tags) })
    .where(eq(tags.groupId, group.id))
    .returning({ id: tags.id, userId: tags.userId })
  const movedItems = await tx
    .update(items)
    .set({ ...personal, userId: recipientOf(items) })
    .where(eq(items.groupId, group.id))
    .returning({ id: items.id, userId: items.userId })
  // list_items.group_id には外部キーがない。リストの商品は、自分の group_id ではなく、親のリストと同じ人のものにする
  await tx
    .update(listItems)
    .set({
      ...personal,
      userId: sql`coalesce((SELECT ${shoppingLists.userId} FROM ${shoppingLists} WHERE ${shoppingLists.id} = ${listItems.listId}), ${listItems.userId})`,
    })
    .where(or(eq(listItems.groupId, group.id), inArray(listItems.listId, lists.map((list) => list.id))))
  for (const { userId } of [...lists, ...movedTags, ...movedItems]) if (userId) recipients.add(userId)

  if (!ownerReads) {
    const lost = (rows: readonly { id: string; userId: string | null }[], ids: readonly string[]) => {
      const targets = new Set(ids)
      return rows.filter((row) => row.userId === ownerId && targets.has(row.id)).map((row) => row.id)
    }
    const deleted = { deletedAt: sql`now()`, updatedAt: sql`now()` }
    const lostLists = lost(lists, unreadable.shopping_lists)
    const ownLists = lists.filter((list) => list.userId === ownerId).map((list) => list.id)
    await tx.update(items).set(deleted).where(and(inArray(items.id, lost(movedItems, unreadable.items)), isNull(items.deletedAt)))
    await tx.update(tags).set(deleted).where(and(inArray(tags.id, lost(movedTags, unreadable.tags)), isNull(tags.deletedAt)))
    await tx
      .update(shoppingLists)
      .set(deleted)
      .where(and(inArray(shoppingLists.id, lostLists), isNull(shoppingLists.deletedAt)))
    // 消えるリストの商品と、オーナーのものになったリストの、読めない商品
    await tx
      .update(listItems)
      .set(deleted)
      .where(
        and(
          or(
            inArray(listItems.listId, lostLists),
            and(inArray(listItems.listId, ownLists), inArray(listItems.id, unreadable.list_items))
          ),
          isNull(listItems.deletedAt)
        )
      )
  }

  if (group.migratedAt) return
  // 切り替え中に消したときだけ平文が残る。受け取った人の端末が、もう一度移行を流せるようにする
  const withPlaintext: string[] = []
  for (const userId of [...recipients].sort()) {
    if ((await findPlaintextRows(tx, userId, 1)).length > 0) withPlaintext.push(userId)
  }
  await reopenMigration(tx, withPlaintext)
}
