import { eq, and, gt, inArray, isNull, lt, notExists, or, sql } from "drizzle-orm"
import { db } from "@/infrastructure/db/drizzle/client"
import { isUniqueViolation } from "@/infrastructure/db/errors"
import {
  groups,
  groupMembers,
  inviteCodeAttempts,
  items,
  itemTags,
  listItems,
  shoppingLists,
  tags,
  users,
} from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { GroupEncryption } from "@/modules/e2ee/domain/groupEncryption"
import type { LockedGroup } from "@/modules/e2ee/domain/repositories/GroupKeyRepository"
import { LockedDrizzleGroup, readMemberIds } from "@/modules/e2ee/infrastructure/DrizzleGroupKeyRepository"
import { lockKeySet, lockOutWrites, reopenMigration } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import { expelMember, releaseGroupRows, type ReleaseOptions } from "@/modules/e2ee/infrastructure/encryptedGroup"
import { noticeAgentsOnLeave } from "@/modules/e2ee/infrastructure/groupAgents"
import { groupEncryptionColumns } from "@/modules/e2ee/infrastructure/groupEncryptionState"
import { runWithNotices, type NoticeWriter } from "@/modules/notifications/infrastructure/runWithNotices"
import { rejectEncryptedColumns } from "@/modules/sync/application/e2eeRules"
import { GroupNameRejectedError, GroupOwnerRemovalError } from "../../domain/errors"
import type { GroupRepository } from "../../domain/repositories/GroupRepository"
import type { Group, GroupWithMemberCount, CreateGroupInput, UpdateGroupInput } from "../../domain/entities/Group"

import {
  generateInviteCode,
  inviteCodeExpiresAt,
  normalizeInviteCode,
} from "../../domain/entities/InviteCode"

/** 試行履歴の保持期間（これより古い履歴は試行時に削除する） */
const ATTEMPT_RETENTION_MS = 24 * 60 * 60 * 1000
/** 画面に返すグループの列。暗号化の状態の列（#300）は、使う所だけで読む */
const groupColumns = {
  id: groups.id,
  name: groups.name,
  inviteCode: groups.inviteCode,
  inviteEnabled: groups.inviteEnabled,
  inviteCodeExpiresAt: groups.inviteCodeExpiresAt,
  createdAt: groups.createdAt,
  updatedAt: groups.updatedAt,
}
/** グループ作成時に、招待コードが重複したら作り直す回数（#73-3） */
const CREATE_GROUP_MAX_ATTEMPTS = 3
/** グループの削除で、ロックする利用者を読んだ後に持ち主かメンバーが増えたらやり直す回数（#299） */
const DELETE_GROUP_MAX_ATTEMPTS = 5
import type { GroupMemberWithUser, CreateGroupMemberInput } from "../../domain/entities/GroupMember"

/** グループの行をロックして、暗号化の状態を読む（なければ undefined） */
async function lockGroupForUpdate(tx: DbTransaction, id: string): Promise<GroupEncryption | undefined> {
  const [state] = await tx.select(groupEncryptionColumns).from(groups).where(eq(groups.id, id)).for("update")
  return state
}

/** グループの行の持ち主（リストの商品は、親のリストの持ち主のものになる） */
export async function findRowOwners(tx: DbTransaction, groupId: string): Promise<string[]> {
  const owners = new Set<string>()
  for (const table of [items, tags, shoppingLists]) {
    const rows = await tx.selectDistinct({ userId: table.userId }).from(table).where(eq(table.groupId, groupId))
    for (const { userId } of rows) if (userId) owners.add(userId)
  }
  return [...owners]
}

/** 平文のグループの行を、作った人の個人の行にする */
async function releasePlainRows(tx: DbTransaction, id: string): Promise<void> {
  // 論理削除された行も含めて個人の行にし、updated_at を進めて次の pull に出す。field_modified_at は変えない
  const personal = { groupId: null, updatedAt: sql`now()` }
  const lists = await tx
    .update(shoppingLists)
    .set(personal)
    .where(eq(shoppingLists.groupId, id))
    .returning({ id: shoppingLists.id, userId: shoppingLists.userId })
  const movedTags = await tx.update(tags).set(personal).where(eq(tags.groupId, id)).returning({ userId: tags.userId })
  const movedItems = await tx.update(items).set(personal).where(eq(items.groupId, id)).returning({ userId: items.userId })
  // list_items.group_id には外部キーがない。グループのリストの商品は、自分の group_id が違っていても対象にする
  await tx
    .update(listItems)
    .set(personal)
    .where(or(eq(listItems.groupId, id), inArray(listItems.listId, lists.map((list) => list.id))))
  const owners = new Set([...lists, ...movedTags, ...movedItems].flatMap(({ userId }) => userId ?? []))
  await reopenMigration(tx, [...owners])
}

/**
 * 個人のものになった商品から、同じ人の個人のタグでないものとの結び付きを外す（#330。残すと、商品の編集が断られる）。
 * 持ち主が決まった後に呼ぶ。商品の updated_at は個人の行にしたときに進んでいるので、端末にも次の pull で届く
 */
async function unlinkForeignTags(tx: DbTransaction, itemIds: string[]): Promise<void> {
  if (itemIds.length === 0) return
  const ownTag = tx
    .select({ id: tags.id })
    .from(tags)
    .innerJoin(items, eq(items.userId, tags.userId))
    .where(and(eq(tags.id, itemTags.tagId), eq(items.id, itemTags.itemId), isNull(tags.groupId)))
  await tx.delete(itemTags).where(and(inArray(itemTags.itemId, itemIds), notExists(ownTag)))
}

/**
 * グループの行を個人の行にして、グループを消す。グループの削除と、退会の実行（#360）で使う。
 * メンバー・行の持ち主の鍵の組（ID の順）とグループの行（FOR UPDATE）は、呼ぶ側がロックしておく
 * @param ownerId 切り替えの始まったグループで、ほかに受け取る人のいない行を受け取る人
 */
export async function releaseAndDeleteGroup(
  tx: DbTransaction,
  group: GroupEncryption,
  ownerId: string | null,
  options: ReleaseOptions
): Promise<void> {
  const groupItems = await tx.select({ id: items.id }).from(items).where(eq(items.groupId, group.id))
  if (group.encryptionStartedAt) {
    if (!ownerId) throw new Error("オーナーのいないグループは削除できません")
    await releaseGroupRows(tx, group, ownerId, options)
  } else {
    await releasePlainRows(tx, group.id)
  }
  await unlinkForeignTags(tx, groupItems.map((item) => item.id))
  // 鍵と包みは、残った行を読むために残す（e2ee_group_keys.group_id は外部キーでない）
  await tx.delete(groups).where(eq(groups.id, group.id))
}

/**
 * Drizzleを使用したグループリポジトリ実装
 */
export class DrizzleGroupRepository implements GroupRepository {
  // === グループ ===

  createWithOwner(input: CreateGroupInput): Promise<Group> {
    // グループとオーナーを 1 つのトランザクションで作る（#73-3）。
    // オーナーの追加に失敗したら、オーナーのいないグループを残さない
    return this.withInviteCodeRetry(() => db.transaction((tx) => this.insertWithOwner(tx, input)))
  }

  async createEncrypted(
    input: CreateGroupInput,
    work: (locked: LockedGroup, created: boolean) => Promise<void>
  ): Promise<Group | null> {
    return this.withInviteCodeRetry(() =>
      db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
        // ほかの処理と同じく「鍵の組 → グループの行」の順にロックする
        const keySet = await lockKeySet(tx, input.ownerId)
        const [existing] = await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, input.id)).for("update")
        if (!existing) await this.insertWithOwner(tx, input)
        const [state] = await tx.select(groupEncryptionColumns).from(groups).where(eq(groups.id, input.id))
        // すでにあるグループなら、応答を受け取れなかった本人の送り直しかもしれない。work が確かめる
        const memberIds = await readMemberIds(tx, input.id)
        if (!state || !memberIds.includes(input.ownerId)) return null
        const keySets = new Map(keySet ? [[input.ownerId, keySet]] : [])
        await work(new LockedDrizzleGroup(tx, state, memberIds, keySets), !existing)
        const [group] = await tx.select(groupColumns).from(groups).where(eq(groups.id, input.id))
        return group
      })
    )
  }

  private async insertWithOwner(tx: DbTransaction, input: CreateGroupInput): Promise<Group> {
    const now = new Date()
    const [group] = await tx.insert(groups).values({
      id: input.id,
      name: input.name,
      inviteCode: generateInviteCode(),
      inviteCodeExpiresAt: inviteCodeExpiresAt(now),
      createdAt: now,
      updatedAt: now,
    }).returning(groupColumns)

    await tx.insert(groupMembers).values({
      id: crypto.randomUUID(),
      groupId: input.id,
      userId: input.ownerId,
      role: "owner",
      joinedAt: now,
    })

    return group
  }

  private async withInviteCodeRetry<T>(create: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await create()
      } catch (error) {
        // 招待コードがほかのグループと重なったときだけ、コードを作り直して再試行する
        if (attempt < CREATE_GROUP_MAX_ATTEMPTS && isUniqueViolation(error, "invite_code")) continue
        throw error
      }
    }
  }

  async findById(id: string): Promise<Group | null> {
    const result = await db.select(groupColumns).from(groups).where(eq(groups.id, id))
    return result[0] ?? null
  }

  async findByInviteCode(inviteCode: string): Promise<Group | null> {
    const result = await db
      .select(groupColumns)
      .from(groups)
      .where(eq(groups.inviteCode, normalizeInviteCode(inviteCode)))
    return result[0] ?? null
  }

  async findByUserId(userId: string): Promise<GroupWithMemberCount[]> {
    // メンバー数をサブクエリで取得
    const memberCountSubquery = db
      .select({
        groupId: groupMembers.groupId,
        count: sql<number>`count(*)::int`.as("count"),
      })
      .from(groupMembers)
      .groupBy(groupMembers.groupId)
      .as("member_counts")

    const result = await db
      .select({
        ...groupColumns,
        memberCount: memberCountSubquery.count,
      })
      .from(groups)
      .innerJoin(groupMembers, eq(groups.id, groupMembers.groupId))
      .leftJoin(memberCountSubquery, eq(groups.id, memberCountSubquery.groupId))
      .where(eq(groupMembers.userId, userId))

    return result.map((row) => ({
      ...row,
      memberCount: row.memberCount ?? 0,
    }))
  }

  async update(input: UpdateGroupInput): Promise<Group> {
    const updateData: Partial<typeof groups.$inferInsert> = {
      updatedAt: new Date(),
    }

    if (input.name !== undefined) {
      updateData.name = input.name
    }

    return db.transaction(async (tx) => {
      // 切り替えの完了・鍵の入れ替えと並ばせて、グループの行の受け付けの規則を当てる（#300）
      const state = (await lockGroupForUpdate(tx, input.id)) ?? null
      const reason = state && input.name !== undefined ? rejectEncryptedColumns(null, state, "groups", input) : null
      if (reason) throw new GroupNameRejectedError(reason)
      const [updated] = await tx
        .update(groups)
        .set(updateData)
        .where(eq(groups.id, input.id))
        .returning(groupColumns)
      return updated
    })
  }

  /**
   * グループを消す。平文のグループの行は、作った人の個人の行になる（#299。design-migration.md の「グループを消したときの行」）。
   * その行は平文なので、同じトランザクションで持ち主の migrated_at を戻し、端末がもう一度移行を流せるようにする。
   * 切り替えの始まったグループの行は、releaseGroupRows で受け取る人を決める（#300 の design.md の D7）
   */
  async delete(id: string, options: { confirmDataLoss: boolean } = { confirmDataLoss: false }): Promise<void> {
    for (let attempt = 1; attempt <= DELETE_GROUP_MAX_ATTEMPTS; attempt++) {
      if (await runWithNotices(db, (tx, notices) => this.deleteInTransaction(tx, notices, id, options))) return
    }
    throw new Error("グループの持ち主やメンバーが続けて増えたため、グループを削除できませんでした")
  }

  /** 消せたら true。ロックしていない利用者の行やメンバーが増えていたら、何も変えずに false */
  private async deleteInTransaction(
    tx: DbTransaction,
    notices: NoticeWriter,
    id: string,
    options: { confirmDataLoss: boolean }
  ): Promise<boolean> {
    // 長いトランザクションを作らない（pull のカーソルの 60 秒のさかのぼりの前提。sync.push と同じ）
    await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
    // sync.push と同じく「鍵の組 → グループ → 行」の順にロックする。書き込めるのはメンバーだけなので、メンバーも止める
    const locked = new Set([...(await this.findMemberIds(tx, id)), ...(await findRowOwners(tx, id))])
    for (const userId of [...locked].sort()) await lockOutWrites(tx, userId)
    // グループの行を取り、新しい行の追加（外部キーの共有ロック）を止めてから、持ち主とメンバーを確かめ直す
    const state = await lockGroupForUpdate(tx, id)
    const owners = await findRowOwners(tx, id)
    const members = await this.findMemberIds(tx, id)
    if ([...owners, ...members].some((userId) => !locked.has(userId))) return false
    if (!state) return true

    const [groupOwner] = await tx
      .select({ userId: groupMembers.userId })
      .from(groupMembers)
      .where(and(eq(groupMembers.groupId, id), eq(groupMembers.role, "owner")))
    // 消せるのはオーナーだけなので、オーナーのほかのメンバーに知らせる（#376）
    const others = members.filter((userId) => userId !== groupOwner?.userId)
    await notices.add(others, { kind: "group_deleted", groupId: id }, new Date())
    await releaseAndDeleteGroup(tx, state, groupOwner?.userId ?? null, options)
    return true
  }

  private async findMemberIds(tx: DbTransaction, groupId: string): Promise<string[]> {
    const rows = await tx
      .select({ userId: groupMembers.userId })
      .from(groupMembers)
      .where(eq(groupMembers.groupId, groupId))
    return rows.map((row) => row.userId)
  }

  async regenerateInviteCode(id: string): Promise<Group> {
    const now = new Date()
    const [updated] = await db
      .update(groups)
      .set({
        inviteCode: generateInviteCode(),
        inviteCodeExpiresAt: inviteCodeExpiresAt(now),
        updatedAt: now,
      })
      .where(eq(groups.id, id))
      .returning(groupColumns)

    return updated
  }

  async setInviteEnabled(id: string, enabled: boolean): Promise<Group> {
    const [updated] = await db
      .update(groups)
      .set({
        inviteEnabled: enabled,
        updatedAt: new Date(),
      })
      .where(eq(groups.id, id))
      .returning(groupColumns)

    return updated
  }

  async recordInviteCodeAttempt(userId: string, windowMs: number): Promise<number> {
    const now = new Date()

    // 先に記録してから数える（同時に送られた試行どうしも互いに数えられる）
    await db.insert(inviteCodeAttempts).values({
      id: crypto.randomUUID(),
      userId,
      attemptedAt: now,
    })

    await db
      .delete(inviteCodeAttempts)
      .where(
        and(
          eq(inviteCodeAttempts.userId, userId),
          lt(inviteCodeAttempts.attemptedAt, new Date(now.getTime() - ATTEMPT_RETENTION_MS))
        )
      )

    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(inviteCodeAttempts)
      .where(
        and(
          eq(inviteCodeAttempts.userId, userId),
          gt(inviteCodeAttempts.attemptedAt, new Date(now.getTime() - windowMs))
        )
      )

    return row?.count ?? 0
  }

  // === メンバー ===

  async addMemberToPlainGroup(input: CreateGroupMemberInput): Promise<boolean> {
    return db.transaction(async (tx) => {
      // 切り替えの開始（FOR UPDATE）と並ばせて、鍵のないメンバーができるのを防ぐ
      const state = await lockGroupForUpdate(tx, input.groupId)
      if (!state || state.encryptionStartedAt) return false
      await tx.insert(groupMembers).values({ ...input, joinedAt: new Date() })
      return true
    })
  }

  async removeMember(groupId: string, userId: string, removedBy: string): Promise<void> {
    await runWithNotices(db, async (tx, notices) => {
      const now = new Date()
      const notifyRemoved = async () => {
        if (userId !== removedBy) await notices.add([userId], { kind: "group_removed", groupId }, now)
      }
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
      // ほかの処理と同じく「鍵の組 → グループの行」の順にロックする
      await lockKeySet(tx, userId)
      const state = await lockGroupForUpdate(tx, groupId)
      // 呼ぶ側がオーナーでないことを確かめた後に、前のオーナーの退会で引き継いでいるかもしれない（#360）。
      // 外すと、オーナーのいないグループが残る
      const [member] = await tx
        .select({ role: groupMembers.role })
        .from(groupMembers)
        .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)))
      if (member?.role === "owner") throw new GroupOwnerRemovalError()
      // メンバーでない人の ID も、ここまで来る。知っている ID の他人に、お知らせを送りつけさせない（#376）
      if (state?.encryptionStartedAt) {
        const memberIds = await readMemberIds(tx, groupId)
        if (memberIds.includes(userId)) {
          await notifyRemoved()
          await noticeAgentsOnLeave(tx, notices, { groupId, leavingId: userId, actorId: removedBy }, now)
        }
        await expelMember(tx, state, memberIds, userId, now)
        return
      }
      const removed = await tx
        .delete(groupMembers)
        .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)))
        .returning({ id: groupMembers.id })
      if (removed.length > 0) await notifyRemoved()
    })
  }

  async findMembers(groupId: string): Promise<GroupMemberWithUser[]> {
    const result = await db
      .select({
        id: groupMembers.id,
        groupId: groupMembers.groupId,
        userId: groupMembers.userId,
        role: groupMembers.role,
        joinedAt: groupMembers.joinedAt,
        user: {
          id: users.id,
          name: users.name,
          email: users.email,
        },
      })
      .from(groupMembers)
      .innerJoin(users, eq(groupMembers.userId, users.id))
      .where(eq(groupMembers.groupId, groupId))

    return result as GroupMemberWithUser[]
  }

  async isMember(groupId: string, userId: string): Promise<boolean> {
    const result = await db
      .select({ id: groupMembers.id })
      .from(groupMembers)
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)))

    return result.length > 0
  }

  async isOwner(groupId: string, userId: string): Promise<boolean> {
    const result = await db
      .select({ id: groupMembers.id })
      .from(groupMembers)
      .where(
        and(
          eq(groupMembers.groupId, groupId),
          eq(groupMembers.userId, userId),
          eq(groupMembers.role, "owner")
        )
      )

    return result.length > 0
  }
}

// シングルトンインスタンス
export const groupRepository = new DrizzleGroupRepository()
