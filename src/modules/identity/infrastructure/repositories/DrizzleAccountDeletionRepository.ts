import { and, asc, eq, inArray, ne } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { accountDeletions, groupMembers, groups, users } from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import { findKeyHolders, groupEncryptionColumns } from "@/modules/e2ee/infrastructure/groupEncryptionState"
import { runWithNotices } from "@/modules/notifications/infrastructure/runWithNotices"
import { groupChoicesSchema, type AccountDeletionErrorCode, type GroupChoice } from "@/shared/schemas/accountDeletion"
import {
  executeAfterFrom,
  findKeyLossGroups,
  findRequestProblem,
  type DepartingGroup,
} from "../../domain/services/accountDeletionPolicy"

/** 申し込みの内容の誤り。code だけを画面に返す */
export class AccountDeletionRequestError extends Error {
  constructor(readonly code: AccountDeletionErrorCode) {
    super(code)
    this.name = "AccountDeletionRequestError"
  }
}

/** 退会の画面に出す、本人のグループ。グループの名前は端末で解くので入れない */
export interface DeletionPreviewGroup {
  groupId: string
  role: string
  /** 暗号化したグループか（切り替え中を含む） */
  isEncrypted: boolean
  /** 本人が鍵を持つ最後の人で、残すとほかのメンバーが読めなくなりうる */
  isLastKeyHolder: boolean
  /** 本人を除いた今のメンバー（鍵を持つ人、参加の古い人の順）。平文のグループでは holdsKey は全員 true */
  members: { userId: string; name: string; holdsKey: boolean }[]
}

/** 残る人に知らせるグループと、その人たち */
export interface KeyLossGroup {
  groupId: string
  memberIds: string[]
}

export interface RequestResult {
  executeAfter: Date
  /** この要求で申し込みができたか（すでにあれば false。メールはできたときだけ送る） */
  created: boolean
  keyLossGroups: KeyLossGroup[]
}

/** グループが消える（deletion）か、読めなくなりうる（key-loss）日 */
export interface GroupDepartureNotice {
  kind: "deletion" | "key-loss"
  executeAfter: Date
}

interface MemberGroup extends DepartingGroup {
  role: string
  isEncrypted: boolean
  others: { userId: string; joinedAt: Date; holdsKey: boolean }[]
}

/** 申し込みと取り消しが重なったときに、入れ直す回数 */
const MAX_SAVE_ATTEMPTS = 3

/**
 * 退会の申し込みの読み書き（#360 の design D2）。userId はログイン中の本人のもの。
 * environment は今の環境で、違う環境で受けた申し込み（写しの DB に入ったもの）は、ないものとして扱う
 */
export class DrizzleAccountDeletionRepository {
  constructor(
    private readonly db: DrizzleDB,
    private readonly environment: () => string
  ) {}

  async preview(userId: string): Promise<DeletionPreviewGroup[]> {
    const memberGroups = await this.readGroups(userId)
    const memberIds = [...new Set(memberGroups.flatMap(({ otherMemberIds }) => otherMemberIds))]
    const rows =
      memberIds.length > 0
        ? await this.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, memberIds))
        : []
    const names = new Map(rows.map(({ id, name }) => [id, name ?? ""]))
    return memberGroups.map(({ groupId, role, isEncrypted, isLastKeyHolder, others }) => ({
      groupId,
      role,
      isEncrypted,
      isLastKeyHolder: isLastKeyHolder && others.length > 0,
      members: [...others]
        .sort((a, b) => Number(b.holdsKey) - Number(a.holdsKey) || a.joinedAt.getTime() - b.joinedAt.getTime())
        .map(({ userId: id, holdsKey }) => ({ userId: id, name: names.get(id) ?? "", holdsKey })),
    }))
  }

  /** 今の申し込みの、実行してよい時刻。なければ null */
  async findExecuteAfter(userId: string): Promise<Date | null> {
    const [row] = await this.db
      .select({ executeAfter: accountDeletions.executeAfter })
      .from(accountDeletions)
      .where(and(eq(accountDeletions.userId, userId), eq(accountDeletions.environment, this.environment())))
    return row?.executeAfter ?? null
  }

  /**
   * 申し込む。すでにあれば、期限も選んだ内容も変えずにそれを返す。内容の誤りは AccountDeletionRequestError
   * @param beforeSave 確かめがすべて通り、行を入れる直前に呼ぶ（回数を数え、超えていれば投げる）
   */
  async request(
    userId: string,
    input: { choices: GroupChoice[]; confirmedKeyLossGroupIds: readonly string[] },
    { now, beforeSave }: { now: Date; beforeSave: () => Promise<void> }
  ): Promise<RequestResult> {
    const existing = await this.findExecuteAfter(userId)
    if (existing) return { executeAfter: existing, created: false, keyLossGroups: [] }

    const memberGroups = await this.readGroups(userId)
    const problem = findRequestProblem(memberGroups, input)
    if (problem) throw new AccountDeletionRequestError(problem)
    const keyLossGroups = findKeyLossGroups(memberGroups, input.choices).map(({ groupId, otherMemberIds }) => ({
      groupId,
      memberIds: [...otherMemberIds],
    }))
    await beforeSave()

    const values = {
      requestedAt: now,
      executeAfter: executeAfterFrom(now),
      groupChoices: input.choices,
      warnedGroupIds: keyLossGroups.map(({ groupId }) => groupId),
      environment: this.environment(),
    }
    for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt++) {
      const created = await runWithNotices(this.db, async (tx, notices) => {
        const saved = await tx
          .insert(accountDeletions)
          .values({ userId, ...values })
          .onConflictDoUpdate({
            target: accountDeletions.userId,
            set: values,
            setWhere: ne(accountDeletions.environment, values.environment),
          })
          .returning({ userId: accountDeletions.userId })
        if (saved.length === 0) return false
        await notices.add([userId], { kind: "deletion_requested" }, now)
        for (const { groupId, memberIds } of keyLossGroups) {
          await notices.add(memberIds, { kind: "group_key_loss", groupId }, now)
        }
        return true
      })
      if (created) return { executeAfter: values.executeAfter, created, keyLossGroups }
      // 同時の申し込みが先に入った。その直後に取り消されていたら、入れ直す
      const current = await this.findExecuteAfter(userId)
      if (current) return { executeAfter: current, created: false, keyLossGroups: [] }
    }
    throw new Error("退会の申し込みと取り消しが重なったため、申し込めませんでした")
  }

  /**
   * 取り消す。消した申し込みがあれば true。実行と同じ行を取り合うので、一緒に流すのは本人の users の行を使う文だけにする
   * （本人の実行は、先にこの行を取る。取られていれば待たずにやめるので、向き合って待たない）
   */
  cancel(userId: string, now = new Date()): Promise<boolean> {
    return runWithNotices(this.db, async (tx, notices) => {
      const deleted = await tx
        .delete(accountDeletions)
        .where(and(eq(accountDeletions.userId, userId), eq(accountDeletions.environment, this.environment())))
        .returning({ userId: accountDeletions.userId })
      if (deleted.length === 0) return false
      await notices.add([userId], { kind: "deletion_cancelled" }, now)
      return true
    })
  }

  /**
   * グループの画面に出す知らせ。呼び出し側で、見る人がメンバーであることを確かめる。だれの申し込みかは返さない。
   * 消えるのは、申し込んだ人が今もオーナーのとき。読めなくなるのは、知らせたグループで、今も鍵を持つ最後の人のとき
   */
  async findGroupNotice(groupId: string): Promise<GroupDepartureNotice | null> {
    const requests = await this.db
      .select({
        userId: accountDeletions.userId,
        role: groupMembers.role,
        executeAfter: accountDeletions.executeAfter,
        groupChoices: accountDeletions.groupChoices,
        warnedGroupIds: accountDeletions.warnedGroupIds,
      })
      .from(accountDeletions)
      .innerJoin(
        groupMembers,
        and(eq(groupMembers.userId, accountDeletions.userId), eq(groupMembers.groupId, groupId))
      )
      .where(eq(accountDeletions.environment, this.environment()))
      .orderBy(asc(accountDeletions.executeAfter))
    const deletion = requests.find(({ role, groupChoices }) => {
      const choices = groupChoicesSchema.safeParse(groupChoices).data ?? []
      return role === "owner" && choices.some((choice) => choice.groupId === groupId && choice.action === "delete")
    })
    if (deletion) return { kind: "deletion", executeAfter: deletion.executeAfter }

    const warned = requests.filter(({ warnedGroupIds }) => warnedGroupIds.includes(groupId))
    if (warned.length === 0) return null
    const lastHolder = (await this.findLastKeyHolders([groupId])).get(groupId)
    const last = warned.find(({ userId }) => userId === lastHolder)
    return last ? { kind: "key-loss", executeAfter: last.executeAfter } : null
  }

  /**
   * groupIds のうち、viewerId が今もメンバーで、ほかの人の退会で今も読めなくなりうるグループ（#376）。
   * 判断は findGroupNotice の key-loss と同じ。グループが消える知らせのほうが出るときも、入れる
   */
  async findKeyLossGroupIds(viewerId: string, groupIds: readonly string[]): Promise<Set<string>> {
    if (groupIds.length === 0) return new Set()
    const viewed = this.db
      .select({ groupId: groupMembers.groupId })
      .from(groupMembers)
      .where(and(eq(groupMembers.userId, viewerId), inArray(groupMembers.groupId, [...groupIds])))
    const requests = await this.db
      .select({
        groupId: groupMembers.groupId,
        userId: accountDeletions.userId,
        warnedGroupIds: accountDeletions.warnedGroupIds,
      })
      .from(accountDeletions)
      .innerJoin(groupMembers, eq(groupMembers.userId, accountDeletions.userId))
      .where(
        and(
          eq(accountDeletions.environment, this.environment()),
          ne(accountDeletions.userId, viewerId),
          inArray(groupMembers.groupId, viewed)
        )
      )
    const warned = requests.filter(({ groupId, warnedGroupIds }) => warnedGroupIds.includes(groupId))
    const lastHolders = await this.findLastKeyHolders([...new Set(warned.map(({ groupId }) => groupId))])
    return new Set(
      warned.filter(({ groupId, userId }) => lastHolders.get(groupId) === userId).map(({ groupId }) => groupId)
    )
  }

  /** 暗号化したグループのうち、鍵を持つ人が 1 人だけのものと、その人 */
  private async findLastKeyHolders(groupIds: readonly string[]): Promise<Map<string, string>> {
    if (groupIds.length === 0) return new Map()
    return this.snapshot(async (tx) => {
      const states = await tx.select(groupEncryptionColumns).from(groups).where(inArray(groups.id, [...groupIds]))
      const lastHolders = new Map<string, string>()
      for (const state of states) {
        if (!state.encryptionStartedAt) continue
        const [holder, ...rest] = await findKeyHolders(tx, state)
        if (holder !== undefined && rest.length === 0) lastHolders.set(state.id, holder)
      }
      return lastHolders
    })
  }

  /** 本人がメンバーであるグループ（ID の順）。申し込みの判定は、サーバーが読んだこの内容だけで行う */
  private async readGroups(userId: string): Promise<MemberGroup[]> {
    return this.snapshot(async (tx) => {
      const mine = await tx
        .select({ role: groupMembers.role, state: groupEncryptionColumns })
        .from(groupMembers)
        .innerJoin(groups, eq(groups.id, groupMembers.groupId))
        .where(eq(groupMembers.userId, userId))
        .orderBy(asc(groups.id))
      if (mine.length === 0) return []
      const members = await tx
        .select({ groupId: groupMembers.groupId, userId: groupMembers.userId, joinedAt: groupMembers.joinedAt })
        .from(groupMembers)
        .where(
          and(
            inArray(groupMembers.groupId, mine.map(({ state }) => state.id)),
            ne(groupMembers.userId, userId)
          )
        )
      const result: MemberGroup[] = []
      for (const { role, state } of mine) {
        const holders = state.encryptionStartedAt ? await findKeyHolders(tx, state) : null
        const others = members
          .filter(({ groupId }) => groupId === state.id)
          .map((member) => ({
            userId: member.userId,
            joinedAt: member.joinedAt,
            holdsKey: holders?.has(member.userId) ?? true,
          }))
        result.push({
          groupId: state.id,
          role,
          isOwner: role === "owner",
          isEncrypted: holders !== null,
          isLastKeyHolder: holders?.size === 1 && holders.has(userId),
          otherMemberIds: others.map((member) => member.userId),
          others,
        })
      }
      return result
    })
  }

  /** メンバーと鍵を、同じ時点の内容で読む */
  private snapshot<T>(work: (tx: DbTransaction) => Promise<T>): Promise<T> {
    return this.db.transaction(work, { isolationLevel: "repeatable read", accessMode: "read only" })
  }
}
