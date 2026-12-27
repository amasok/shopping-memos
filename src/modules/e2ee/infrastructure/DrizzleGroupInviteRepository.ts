import { randomUUID } from "node:crypto"
import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, lt, ne, notExists, or, sql } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import {
  e2eeGroupKeys,
  e2eeGroupKeyWraps,
  e2eeKeySets,
  groupEmailInvites,
  groupJoinRequests,
  groupMembers,
  groupQrInvites,
  groups,
  users,
} from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { Notice } from "@/modules/notifications/domain/notificationKinds"
import { runWithNotices, type NoticeWriter } from "@/modules/notifications/infrastructure/runWithNotices"
import type { GroupAgents } from "../domain/groupAgents"
import { MAX_ACTIVE_INVITES } from "../domain/groupInvite"
import type {
  ApprovableRequest,
  ChainKey,
  EmailInviteView,
  GroupInviteRepository,
  InviteLockOptions,
  JoinRequest,
  JoinRequestKind,
  LockedInviteGroup,
  QrInvite,
  ReceivedInviteView,
} from "../domain/repositories/GroupInviteRepository"
import type { GroupKeyWrap } from "../domain/repositories/GroupKeyRepository"
import type { KeySet } from "../domain/repositories/KeySetRepository"
import { LockedDrizzleGroup, readMemberIds } from "./DrizzleGroupKeyRepository"
import { lockKeySet } from "./DrizzleKeySetRepository"
import type { Reader } from "./encryptedRows"
import { JOIN_REQUEST_TTL_MS } from "../domain/groupInvite"
import { readGroupAgents, writeGroupAgents } from "./groupAgents"
import { approvableRequestCondition, findKeyHolders, groupEncryptionColumns } from "./groupEncryptionState"

type Db = PostgresJsDatabase<typeof schema>

/** 1 回に返す招待・申し込みの数 */
const LIST_LIMIT = 100

/** その利用者のアドレスの HMAC（招待の email_hash と比べる） */
function emailHashOf(executor: Reader, userId: string) {
  return executor.select({ emailHash: users.emailHash }).from(users).where(eq(users.id, userId))
}

/** 期限の過ぎていない、参加（join）の申し込みか */
function validJoinRequest(now: Date) {
  return and(
    eq(groupJoinRequests.kind, "join"),
    gt(groupJoinRequests.requestedAt, new Date(now.getTime() - JOIN_REQUEST_TTL_MS))
  )
}

/** グループの、ある利用者のアドレスあての招待と、本人の申し込みを消す。消す順は、どこでも「招待 → 申し込み」 */
export async function clearInvitesAndRequests(tx: DbTransaction, groupId: string, userId: string): Promise<void> {
  await tx
    .delete(groupEmailInvites)
    .where(and(eq(groupEmailInvites.groupId, groupId), inArray(groupEmailInvites.emailHash, emailHashOf(tx, userId))))
  await tx
    .delete(groupJoinRequests)
    .where(and(eq(groupJoinRequests.groupId, groupId), eq(groupJoinRequests.userId, userId)))
}

/** 招待された人の、参加（join）の申し込みを消す */
async function deleteJoinRequestsFor(tx: DbTransaction, groupId: string, emailHash: string): Promise<void> {
  await tx.delete(groupJoinRequests).where(
    and(
      eq(groupJoinRequests.groupId, groupId),
      eq(groupJoinRequests.kind, "join"),
      inArray(groupJoinRequests.userId, tx.select({ id: users.id }).from(users).where(eq(users.emailHash, emailHash)))
    )
  )
}

/**
 * 退会する人あての招待・その人が出した招待と、対になる参加の申し込み、本人の申し込みを消す（#360 の design D6）。
 * 招待には外部キーのない email_hash しかないので、利用者を消しても残る
 */
export async function clearDepartingUserInvites(tx: DbTransaction, userId: string): Promise<void> {
  const invites = await tx
    .delete(groupEmailInvites)
    .where(or(eq(groupEmailInvites.createdBy, userId), inArray(groupEmailInvites.emailHash, emailHashOf(tx, userId))))
    .returning({ groupId: groupEmailInvites.groupId, emailHash: groupEmailInvites.emailHash })
  for (const { groupId, emailHash } of invites) await deleteJoinRequestsFor(tx, groupId, emailHash)
  await tx.delete(groupJoinRequests).where(eq(groupJoinRequests.userId, userId))
}

/**
 * アドレスを変えた人の、前のアドレスあての招待と、それに対する本人の参加の申し込みを消す（#462 の design D6）。
 * users.email_hash はもう新しい値なので、前の値を受け取る。新しいアドレスあての招待と、本人が出した招待は残す
 */
export async function clearInvitesToUser(tx: DbTransaction, userId: string, previousEmailHash: string): Promise<void> {
  const invites = await tx
    .delete(groupEmailInvites)
    .where(eq(groupEmailInvites.emailHash, previousEmailHash))
    .returning({ groupId: groupEmailInvites.groupId })
  if (invites.length === 0) return
  await tx.delete(groupJoinRequests).where(
    and(
      eq(groupJoinRequests.userId, userId),
      eq(groupJoinRequests.kind, "join"),
      inArray(groupJoinRequests.groupId, invites.map((invite) => invite.groupId))
    )
  )
}

/** 期限の切れたメールの招待と、対になる参加の申し込みを消す（登録していない人のアドレスを残さない） */
export async function purgeExpiredEmailInvites(db: Db, now: Date): Promise<void> {
  await db.transaction(async (tx) => {
    const expired = await tx
      .delete(groupEmailInvites)
      .where(lt(groupEmailInvites.expiresAt, now))
      .returning({ groupId: groupEmailInvites.groupId, emailHash: groupEmailInvites.emailHash })
    for (const { groupId, emailHash } of expired) await deleteJoinRequestsFor(tx, groupId, emailHash)
  })
}

export async function purgeExpiredQrInvites(db: Db, now: Date): Promise<void> {
  await db.delete(groupQrInvites).where(lt(groupQrInvites.expiresAt, now))
}

class LockedDrizzleInviteGroup extends LockedDrizzleGroup implements LockedInviteGroup {
  constructor(
    tx: DbTransaction,
    group: LockedDrizzleGroup["group"],
    memberIds: readonly string[],
    keySets: ReadonlyMap<string, KeySet>,
    readonly name: string,
    private readonly notices: NoticeWriter
  ) {
    super(tx, group, memberIds, keySets)
  }

  addNotice(userIds: readonly string[], notice: Notice, now: Date): Promise<void> {
    return this.notices.add(userIds, notice, now)
  }

  addInviteNotice(emailHash: string, now: Date): Promise<void> {
    const requested = this.tx
      .select({ one: sql`1` })
      .from(groupJoinRequests)
      .where(
        and(
          eq(groupJoinRequests.groupId, this.group.id),
          eq(groupJoinRequests.userId, users.id),
          validJoinRequest(now)
        )
      )
    return this.notices.addByEmailHash(emailHash, { kind: "invite_received" }, now, notExists(requested))
  }

  async keyHolderIds(): Promise<string[]> {
    return [...(await findKeyHolders(this.tx, this.group))]
  }

  async findJoinRequesterByInvite(inviteId: string, now: Date): Promise<string | null> {
    const [row] = await this.tx
      .select({ userId: groupJoinRequests.userId })
      .from(groupEmailInvites)
      .innerJoin(users, eq(users.emailHash, groupEmailInvites.emailHash))
      .innerJoin(
        groupJoinRequests,
        and(eq(groupJoinRequests.groupId, groupEmailInvites.groupId), eq(groupJoinRequests.userId, users.id))
      )
      .where(
        and(
          eq(groupEmailInvites.id, inviteId),
          eq(groupEmailInvites.groupId, this.group.id),
          gt(groupEmailInvites.expiresAt, now),
          validJoinRequest(now)
        )
      )
    return row?.userId ?? null
  }

  async isOwner(userId: string): Promise<boolean> {
    const rows = await this.tx
      .select({ id: groupMembers.id })
      .from(groupMembers)
      .where(
        and(eq(groupMembers.groupId, this.group.id), eq(groupMembers.userId, userId), eq(groupMembers.role, "owner"))
      )
    return rows.length > 0
  }

  async hasMemberWithEmail(emailHash: string): Promise<boolean> {
    const rows = await this.tx
      .select({ id: groupMembers.id })
      .from(groupMembers)
      .innerJoin(users, eq(users.id, groupMembers.userId))
      .where(and(eq(groupMembers.groupId, this.group.id), eq(users.emailHash, emailHash)))
    return rows.length > 0
  }

  async countOtherInvites(emailHash: string, now: Date): Promise<number> {
    const [row] = await this.tx
      .select({ count: sql<number>`count(*)::int` })
      .from(groupEmailInvites)
      .where(
        and(
          eq(groupEmailInvites.groupId, this.group.id),
          ne(groupEmailInvites.emailHash, emailHash),
          gt(groupEmailInvites.expiresAt, now)
        )
      )
    return row?.count ?? 0
  }

  async saveInvite(invite: {
    email: string
    emailHash: string
    createdBy: string
    expiresAt: Date
  }): Promise<{ id: string }> {
    const { expiresAt, createdBy } = invite
    const [row] = await this.tx
      .insert(groupEmailInvites)
      .values({ id: randomUUID(), groupId: this.group.id, ...invite })
      .onConflictDoUpdate({
        target: [groupEmailInvites.groupId, groupEmailInvites.emailHash],
        set: { expiresAt, createdBy },
      })
      .returning({ id: groupEmailInvites.id })
    return row
  }

  async isInvited(inviteId: string, userId: string, now: Date): Promise<boolean> {
    const rows = await this.tx
      .select({ id: groupEmailInvites.id })
      .from(groupEmailInvites)
      .where(
        and(
          eq(groupEmailInvites.id, inviteId),
          eq(groupEmailInvites.groupId, this.group.id),
          inArray(groupEmailInvites.emailHash, emailHashOf(this.tx, userId)),
          gt(groupEmailInvites.expiresAt, now)
        )
      )
    return rows.length > 0
  }

  async deleteInvite(inviteId: string): Promise<boolean> {
    const [invite] = await this.tx
      .delete(groupEmailInvites)
      .where(and(eq(groupEmailInvites.id, inviteId), eq(groupEmailInvites.groupId, this.group.id)))
      .returning({ emailHash: groupEmailInvites.emailHash })
    if (!invite) return false
    await deleteJoinRequestsFor(this.tx, this.group.id, invite.emailHash)
    return true
  }

  clearInvitesAndRequests(userId: string): Promise<void> {
    return clearInvitesAndRequests(this.tx, this.group.id, userId)
  }

  async saveRequest({ userId, ...values }: JoinRequest): Promise<void> {
    await this.tx
      .insert(groupJoinRequests)
      .values({ groupId: this.group.id, userId, ...values })
      .onConflictDoUpdate({ target: [groupJoinRequests.groupId, groupJoinRequests.userId], set: values })
  }

  async deleteRequest(userId: string): Promise<void> {
    await this.tx
      .delete(groupJoinRequests)
      .where(and(eq(groupJoinRequests.groupId, this.group.id), eq(groupJoinRequests.userId, userId)))
  }

  async findApprovable(
    approverId: string,
    applicantId: string,
    now: Date
  ): Promise<Pick<JoinRequest, "kind" | "publicKey" | "agentsAcknowledged"> | null> {
    const [row] = await this.tx
      .select({
        kind: groupJoinRequests.kind,
        publicKey: groupJoinRequests.publicKey,
        agentsAcknowledged: groupJoinRequests.agentsAcknowledged,
      })
      .from(groupJoinRequests)
      .innerJoin(groups, eq(groups.id, groupJoinRequests.groupId))
      .where(
        and(
          eq(groups.id, this.group.id),
          eq(groupJoinRequests.userId, applicantId),
          approvableRequestCondition(this.tx, approverId, now)
        )
      )
    return row ? { ...row, kind: row.kind as JoinRequestKind } : null
  }

  async agents(): Promise<GroupAgents> {
    const agents = await readGroupAgents(this.tx, this.group.id)
    if (!agents) throw new Error("ロックしたグループがありません")
    return agents
  }

  saveAgents(before: GroupAgents, after: GroupAgents): Promise<void> {
    return writeGroupAgents(this.tx, this.group.id, before, after)
  }

  async clearAgentsAcknowledgements(): Promise<void> {
    await this.tx
      .update(groupJoinRequests)
      .set({ agentsAcknowledged: false })
      .where(and(eq(groupJoinRequests.groupId, this.group.id), eq(groupJoinRequests.agentsAcknowledged, true)))
  }

  async addMember(userId: string, { now, agentsAllowedAt }: { now: Date; agentsAllowedAt: Date | null }): Promise<void> {
    await this.tx
      .insert(groupMembers)
      .values({ id: randomUUID(), groupId: this.group.id, userId, role: "member", joinedAt: now, agentsAllowedAt })
    await this.tx
      .update(e2eeKeySets)
      .set({ groupEncryptedAt: now })
      .where(and(eq(e2eeKeySets.userId, userId), isNull(e2eeKeySets.groupEncryptedAt)))
  }

  async putWrap(keyId: string, { userId, ...wrap }: GroupKeyWrap): Promise<void> {
    await this.tx
      .insert(e2eeGroupKeyWraps)
      .values({ keyId, userId, ...wrap })
      .onConflictDoUpdate({ target: [e2eeGroupKeyWraps.keyId, e2eeGroupKeyWraps.userId], set: wrap })
  }

  async replaceQr(qr: QrInvite & { id: string; lookupHash: string; expiresAt: Date }): Promise<boolean> {
    await this.tx.delete(groupQrInvites).where(eq(groupQrInvites.groupId, this.group.id))
    const rows = await this.tx
      .insert(groupQrInvites)
      .values({ groupId: this.group.id, ...qr })
      .onConflictDoNothing()
      .returning({ id: groupQrInvites.id })
    return rows.length > 0
  }

  async deleteQr(qrId: string, userId: string): Promise<void> {
    const owner = await this.isOwner(userId)
    await this.tx
      .delete(groupQrInvites)
      .where(
        and(
          eq(groupQrInvites.id, qrId),
          eq(groupQrInvites.groupId, this.group.id),
          owner ? undefined : eq(groupQrInvites.createdBy, userId)
        )
      )
  }

  async findQr(lookupHash: string, now: Date): Promise<QrInvite | null> {
    const [row] = await this.tx
      .select({
        keyId: groupQrInvites.keyId,
        wrapped: groupQrInvites.wrapped,
        createdBy: groupQrInvites.createdBy,
      })
      .from(groupQrInvites)
      .where(
        and(
          eq(groupQrInvites.lookupHash, lookupHash),
          eq(groupQrInvites.groupId, this.group.id),
          gt(groupQrInvites.expiresAt, now)
        )
      )
    return row ?? null
  }

  chainKeys(): Promise<ChainKey[]> {
    return this.tx
      .select({
        keyId: e2eeGroupKeys.id,
        version: e2eeGroupKeys.version,
        previousWrapped: e2eeGroupKeys.previousWrapped,
      })
      .from(e2eeGroupKeys)
      .where(eq(e2eeGroupKeys.groupId, this.group.id))
      .orderBy(asc(e2eeGroupKeys.version))
  }
}

export class DrizzleGroupInviteRepository implements GroupInviteRepository {
  constructor(private readonly db: Db) {}

  async findInviteGroupId(inviteId: string, userId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ groupId: groupEmailInvites.groupId })
      .from(groupEmailInvites)
      .where(
        and(eq(groupEmailInvites.id, inviteId), inArray(groupEmailInvites.emailHash, emailHashOf(this.db, userId)))
      )
    return row?.groupId ?? null
  }

  async findQrGroupId(lookupHash: string): Promise<string | null> {
    const [row] = await this.db
      .select({ groupId: groupQrInvites.groupId })
      .from(groupQrInvites)
      .where(eq(groupQrInvites.lookupHash, lookupHash))
    return row?.groupId ?? null
  }

  async listInvites(ownerId: string, groupId: string, now: Date): Promise<EmailInviteView[] | null> {
    const [owner] = await this.db
      .select({ id: groupMembers.id })
      .from(groupMembers)
      .where(
        and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, ownerId), eq(groupMembers.role, "owner"))
      )
    if (!owner) return null
    return this.db
      .select({ id: groupEmailInvites.id, email: groupEmailInvites.email, expiresAt: groupEmailInvites.expiresAt })
      .from(groupEmailInvites)
      .where(and(eq(groupEmailInvites.groupId, groupId), gt(groupEmailInvites.expiresAt, now)))
      .orderBy(asc(groupEmailInvites.expiresAt), asc(groupEmailInvites.id))
      .limit(MAX_ACTIVE_INVITES)
  }

  async listReceivedInvites(userId: string, now: Date): Promise<ReceivedInviteView[]> {
    const member = this.db
      .select({ one: sql`1` })
      .from(groupMembers)
      .where(and(eq(groupMembers.groupId, groupEmailInvites.groupId), eq(groupMembers.userId, userId)))
    const requested = this.db
      .select({ one: sql`1` })
      .from(groupJoinRequests)
      .where(
        and(
          eq(groupJoinRequests.groupId, groupEmailInvites.groupId),
          eq(groupJoinRequests.userId, userId),
          validJoinRequest(now)
        )
      )
    return this.db
      .select({
        id: groupEmailInvites.id,
        inviterName: users.name,
        expiresAt: groupEmailInvites.expiresAt,
        requested: sql<boolean>`${exists(requested)}`,
        agentsOn: sql<boolean>`${isNotNull(groups.agentsRequestedAt)}`,
      })
      .from(groupEmailInvites)
      .innerJoin(users, eq(users.id, groupEmailInvites.createdBy))
      .innerJoin(groups, eq(groups.id, groupEmailInvites.groupId))
      .where(
        and(
          inArray(groupEmailInvites.emailHash, emailHashOf(this.db, userId)),
          gt(groupEmailInvites.expiresAt, now),
          notExists(member)
        )
      )
      .orderBy(asc(groupEmailInvites.expiresAt), asc(groupEmailInvites.id))
      .limit(LIST_LIMIT)
  }

  async listApprovableRequests(userId: string, groupId: string, now: Date): Promise<ApprovableRequest[]> {
    const rows = await this.db
      .select({
        userId: groupJoinRequests.userId,
        kind: groupJoinRequests.kind,
        publicKey: groupJoinRequests.publicKey,
        requestedAt: groupJoinRequests.requestedAt,
        name: users.name,
        // 招待と申し込んだ人は、アドレスの HMAC が同じ（招待したアドレスと同じ値になる）
        email: users.email,
        stopsAgents: sql<boolean>`${and(
          eq(groupJoinRequests.kind, "join"),
          eq(groupJoinRequests.agentsAcknowledged, false),
          isNotNull(groups.agentsRequestedAt)
        )}`,
      })
      .from(groupJoinRequests)
      .innerJoin(groups, eq(groups.id, groupJoinRequests.groupId))
      .innerJoin(users, eq(users.id, groupJoinRequests.userId))
      .where(and(eq(groups.id, groupId), approvableRequestCondition(this.db, userId, now)))
      .orderBy(asc(groupJoinRequests.requestedAt), asc(groupJoinRequests.userId))
      .limit(LIST_LIMIT)
    return rows.map((row) => ({ ...row, kind: row.kind as JoinRequestKind }))
  }

  /** groupIds のうち、自分が承認できる申し込みのあるグループと、その種類（#376） */
  async findApprovableKinds(
    userId: string,
    groupIds: readonly string[],
    now: Date
  ): Promise<{ groupId: string; kind: JoinRequestKind }[]> {
    if (groupIds.length === 0) return []
    const rows = await this.db
      .selectDistinct({ groupId: groups.id, kind: groupJoinRequests.kind })
      .from(groupJoinRequests)
      .innerJoin(groups, eq(groups.id, groupJoinRequests.groupId))
      .where(and(inArray(groups.id, [...groupIds]), approvableRequestCondition(this.db, userId, now)))
    return rows.map((row) => ({ ...row, kind: row.kind as JoinRequestKind }))
  }

  findAgents(groupId: string): Promise<GroupAgents | null> {
    return readGroupAgents(this.db, groupId)
  }

  withInviteLock<T>(
    groupId: string,
    { member, keySets: targets = [], group: strength }: InviteLockOptions,
    work: (locked: LockedInviteGroup) => Promise<T>
  ): Promise<{ result: T } | null> {
    return runWithNotices(this.db, async (tx, notices) => {
      // 長いトランザクションを作らない（pull のカーソルの 60 秒のさかのぼりの前提。sync.push と同じ）
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
      // メンバーでない人の要求で、ほかの人の鍵の組をロックしない
      if (member !== undefined && !(await readMemberIds(tx, groupId)).includes(member)) return null
      const keySets = new Map<string, KeySet>()
      for (const id of [...new Set(targets)].sort()) {
        const keySet = await lockKeySet(tx, id)
        if (keySet) keySets.set(id, keySet)
      }
      const [row] = await tx
        .select({ ...groupEncryptionColumns, name: groups.name })
        .from(groups)
        .where(eq(groups.id, groupId))
        .for(strength)
      // 待っている間に、グループが消えたか、メンバーが替わったかもしれないので読み直す
      const memberIds = await readMemberIds(tx, groupId)
      if (!row || (member !== undefined && !memberIds.includes(member))) return null
      const { name, ...group } = row
      return { result: await work(new LockedDrizzleInviteGroup(tx, group, memberIds, keySets, name, notices)) }
    })
  }
}
