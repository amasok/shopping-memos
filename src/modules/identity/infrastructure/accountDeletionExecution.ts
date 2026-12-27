import { and, asc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { EncryptedValueError, rawEncryptedValue, readEncryptedValue } from "@/infrastructure/db/drizzle/encryptedText"
import {
  accountDeletions,
  emailChanges,
  groupMembers,
  groups,
  inviteLinks,
  items,
  listItems,
  loginEvents,
  shoppingLists,
  syncOperations,
  tags,
  users,
} from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { GroupEncryption } from "@/modules/e2ee/domain/groupEncryption"
import { clearDepartingUserInvites } from "@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository"
import { lockOutWrites, readKeySet } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import { expelMember } from "@/modules/e2ee/infrastructure/encryptedGroup"
import { noticeAgentsOnLeave } from "@/modules/e2ee/infrastructure/groupAgents"
import { findKeyHolders, groupEncryptionColumns } from "@/modules/e2ee/infrastructure/groupEncryptionState"
import { deleteOperations } from "@/modules/e2ee/infrastructure/operationLog"
import { runWithNotices, type NoticeWriter } from "@/modules/notifications/infrastructure/runWithNotices"
import { groupChoicesSchema, type GroupChoice } from "@/shared/schemas/accountDeletion"
import {
  chooseSuccessor,
  decideGroupOutcome,
  executeAfterFrom,
  shouldPostpone,
  type GroupOutcome,
} from "../domain/services/accountDeletionPolicy"
import { findRowOwners, releaseAndDeleteGroup } from "./repositories/DrizzleGroupRepository"

/**
 * 退会の実行（#360 の design D4〜D7）。1 人分を 1 つのトランザクションで流し、途中で失敗したら何も変えない
 *
 * ロックの順は「退会の申し込み → 鍵の組（利用者 ID の順）→ グループ（ID の順）→ 本人の users の行 → データの行」。
 * 申し込みの行のほかは、同期の書き込み・グループの操作と同じ順なので、向き合って待たない
 */

/** ロックする利用者かグループが、ロックを待つ間に増えたらやり直す回数 */
const MAX_ATTEMPTS = 5
/**
 * 始めてからこれより長くかかったら、コミットせずに戻す。消したグループの行の updated_at は始めた時刻になり、
 * pull がさかのぼるのは 60 秒までなので、遅れてコミットすると、受け取った人の端末に行の変化が届かない
 */
const MAX_DURATION_MS = 45 * 1000

export interface AccountDeletionOptions {
  now: Date
  /** 今の環境（accountDeletionEnvironment）。違う環境で受けた申し込みは実行しない */
  environment: string
  /** 経過時間を計る時計（ミリ秒）。テストで差し替える */
  clock?: () => number
}

/** コミットした結果。メールは、これを受け取った後に送る */
export type AccountDeletionResult =
  /** 何もしていない（取り消された・期限の前・別の環境の申し込み・ほかのプロセスが実行中） */
  | { status: "skipped" }
  /** 鍵を持つ最後の人だと知らせていないグループがあり、何も消さずに期限を延ばした。残る人にも知らせる */
  | { status: "postponed"; executeAfter: Date; groups: { groupId: string; memberIds: string[] }[] }
  /** 利用者を消した。email は完了のメールの宛先で、復号できなければ null */
  | { status: "executed"; email: string | null }

interface Member {
  userId: string
  role: string
  joinedAt: Date
}

interface GroupPlan {
  groupId: string
  outcome: GroupOutcome
  isMember: boolean
  choice: GroupChoice | undefined
  /** 本人を除いた今のメンバー */
  others: Member[]
}

/** 期限を過ぎた 1 人分の退会を実行する。失敗したら例外にし、何も変えない（次の掃除でやり直す） */
export async function executeAccountDeletion(
  db: Pick<DrizzleDB, "transaction" | "select" | "delete">,
  userId: string,
  options: AccountDeletionOptions
): Promise<AccountDeletionResult> {
  const clock = options.clock ?? Date.now
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const startedAt = clock()
    const result = await runWithNotices(db, async (tx, notices) => {
      const outcome = await executeInTransaction(tx, notices, userId, options)
      if (clock() - startedAt > MAX_DURATION_MS) throw new Error("退会の実行に時間がかかりすぎたため、取りやめました")
      return outcome
    })
    if (result !== "changed") return result
  }
  throw new Error("グループやメンバーが続けて増えたため、退会を実行できませんでした")
}

/** ロックを待つ間に、ロックしていない利用者かグループが増えていたら、何も変えずに "changed" */
async function executeInTransaction(
  tx: DbTransaction,
  notices: NoticeWriter,
  userId: string,
  { now, environment }: AccountDeletionOptions
): Promise<AccountDeletionResult | "changed"> {
  await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
  const [request] = await tx
    .select({ groupChoices: accountDeletions.groupChoices, warnedGroupIds: accountDeletions.warnedGroupIds })
    .from(accountDeletions)
    .where(
      and(
        eq(accountDeletions.userId, userId),
        eq(accountDeletions.environment, environment),
        lte(accountDeletions.executeAfter, now)
      )
    )
    .for("update", { skipLocked: true })
  if (!request) return { status: "skipped" }
  const choices = groupChoicesSchema.parse(request.groupChoices)

  const locked = await lockAll(tx, userId, choices)
  if (!locked) return "changed"
  const { plans, states, email } = locked

  const holdersOf = new Map<string, Set<string>>()
  for (const plan of plans) {
    const state = stateOf(states, plan.groupId)
    if (state.encryptionStartedAt && plan.outcome !== "delete") {
      holdersOf.set(plan.groupId, await findKeyHolders(tx, state))
    }
  }
  const unwarned = plans.filter(({ groupId, outcome }) => {
    const holders = holdersOf.get(groupId)
    const isLastKeyHolder = holders?.size === 1 && holders.has(userId)
    return shouldPostpone({ groupId, outcome, isLastKeyHolder }, request.warnedGroupIds)
  })
  if (unwarned.length > 0) return postpone(tx, notices, userId, now, request.warnedGroupIds, unwarned)

  for (const plan of plans) {
    const { groupId, outcome, others } = plan
    const state = stateOf(states, groupId)
    if (outcome === "delete") {
      await notices.add(others.map((member) => member.userId), { kind: "group_deleted", groupId }, now)
      // 本人が受け取った行は、この後の利用者の削除で消える
      await releaseAndDeleteGroup(tx, state, userId, { confirmDataLoss: true, recipients: "wrap-owners" })
    } else {
      if (plan.isMember) await noticeAgentsOnLeave(tx, notices, { groupId, leavingId: userId, actorId: userId }, now)
      const newOwner = await leaveGroup(tx, userId, plan, state, holdersOf.get(groupId), now)
      if (outcome === "transfer") await notices.add([newOwner], { kind: "group_ownership_received", groupId }, now)
    }
  }
  await alignListItemOwners(tx, userId)
  await clearDepartingUserInvites(tx, userId)
  await deleteOperations(tx, eq(syncOperations.userId, userId))
  await tx.update(inviteLinks).set({ usedBy: null }).where(eq(inviteLinks.usedBy, userId))
  await detachLoginHistory(tx, userId)

  await assertNothingShared(tx, userId)
  await tx.delete(users).where(eq(users.id, userId))
  return { status: "executed", email }
}

/** 鍵の組 → グループ → 本人の users の行の順にロックし、行き先を決め直す。ロックしていないもの（グループ・利用者・本人の鍵の組）が増えていたら null */
async function lockAll(tx: DbTransaction, userId: string, choices: readonly GroupChoice[]) {
  const before = await planGroups(tx, userId, choices)
  const lockedUsers = await findAffectedUsers(tx, userId, before)
  // 並べ方は、グループの削除（DrizzleGroupRepository）と同じにする
  let hadKeySet = false
  for (const id of [...lockedUsers].sort()) {
    const keySet = await lockOutWrites(tx, id)
    if (id === userId) hadKeySet = keySet !== null
  }

  const groupIds = before.map(({ groupId }) => groupId)
  const states = new Map<string, GroupEncryption>()
  if (groupIds.length > 0) {
    const rows = await tx
      .select(groupEncryptionColumns)
      .from(groups)
      .where(inArray(groups.id, groupIds))
      .orderBy(asc(groups.id))
      .for("update")
    for (const row of rows) states.set(row.id, row)
  }
  // 平文のグループの作成とコードでの参加は、鍵の組を取らないが、外部キーの確かめでこの行を待つ。
  // ここから先は、本人のメンバーの行が増えない
  const [user] = await tx
    .select({ email: rawEncryptedValue(users.email) })
    .from(users)
    .where(eq(users.id, userId))
    .for("update")
  // 鍵の準備も、外部キーの確かめで users の行を待つ。ロックの間に本人の鍵の組ができていたら、その行をロックした書き込みが
  // 動いているかもしれない（sync_operations に記録が残る）ので、やり直してロックする
  if (!hadKeySet && (await readKeySet(tx, userId))) return null

  const plans = await planGroups(tx, userId, choices)
  if (plans.some(({ groupId }) => !states.has(groupId))) return null
  if ([...(await findAffectedUsers(tx, userId, plans))].some((id) => !lockedUsers.has(id))) return null
  return { plans, states, email: decryptEmail(user?.email ?? null) }
}

/** 本人がメンバーか、本人の行の残っているグループの、行き先（グループ ID の順） */
async function planGroups(tx: DbTransaction, userId: string, choices: readonly GroupChoice[]): Promise<GroupPlan[]> {
  const groupIds = await findRelatedGroupIds(tx, userId)
  if (groupIds.length === 0) return []
  const rows = await tx
    .select({
      groupId: groupMembers.groupId,
      userId: groupMembers.userId,
      role: groupMembers.role,
      joinedAt: groupMembers.joinedAt,
    })
    .from(groupMembers)
    .where(inArray(groupMembers.groupId, groupIds))
  return groupIds.map((groupId) => {
    const members = rows.filter((row) => row.groupId === groupId)
    const self = members.find((member) => member.userId === userId)
    const others = members.filter((member) => member.userId !== userId)
    const choice = choices.find((entry) => entry.groupId === groupId)
    const outcome = decideGroupOutcome({ isOwner: self?.role === "owner", otherMemberCount: others.length, choice })
    return { groupId, outcome, isMember: self !== undefined, choice, others }
  })
}

async function findRelatedGroupIds(tx: DbTransaction, userId: string): Promise<string[]> {
  const ids = new Set<string>()
  for (const table of [groupMembers, items, tags, shoppingLists]) {
    const rows = await tx.selectDistinct({ groupId: table.groupId }).from(table).where(eq(table.userId, userId))
    for (const { groupId } of rows) if (groupId) ids.add(groupId)
  }
  // リストの商品の属するグループは、自分の group_id ではなく、親のリストで決まる
  const parents = await tx
    .selectDistinct({ groupId: shoppingLists.groupId })
    .from(listItems)
    .innerJoin(shoppingLists, eq(shoppingLists.id, listItems.listId))
    .where(and(eq(listItems.userId, userId), isNotNull(shoppingLists.groupId)))
  for (const { groupId } of parents) if (groupId) ids.add(groupId)
  return [...ids].sort()
}

/** 書き込みを止める利用者: 本人・メンバーであるグループのメンバー・消すグループの行の持ち主 */
async function findAffectedUsers(tx: DbTransaction, userId: string, plans: readonly GroupPlan[]): Promise<Set<string>> {
  const affected = new Set([userId])
  for (const { groupId, isMember, outcome, others } of plans) {
    if (isMember) for (const member of others) affected.add(member.userId)
    if (outcome === "delete") for (const owner of await findRowOwners(tx, groupId)) affected.add(owner)
  }
  return affected
}

function stateOf(states: ReadonlyMap<string, GroupEncryption>, groupId: string): GroupEncryption {
  const state = states.get(groupId)
  if (!state) throw new Error("ロックしていないグループがあります")
  return state
}

async function postpone(
  tx: DbTransaction,
  notices: NoticeWriter,
  userId: string,
  now: Date,
  warnedGroupIds: readonly string[],
  unwarned: readonly GroupPlan[]
): Promise<AccountDeletionResult> {
  const executeAfter = executeAfterFrom(now)
  await tx
    .update(accountDeletions)
    .set({ executeAfter, warnedGroupIds: [...warnedGroupIds, ...unwarned.map(({ groupId }) => groupId)] })
    .where(eq(accountDeletions.userId, userId))
  const affected = unwarned.map(({ groupId, others }) => ({ groupId, memberIds: others.map((member) => member.userId) }))
  await notices.add([userId], { kind: "deletion_postponed" }, now)
  for (const { groupId, memberIds } of affected) await notices.add(memberIds, { kind: "group_key_loss", groupId }, now)
  return { status: "postponed", executeAfter, groups: affected }
}

/**
 * 残るグループで、本人の足した行を（引き継いだ後の）オーナーに付け替え、本人を外す。
 * 行の見え方は変わらないので、updated_at は進めない（全員に取り直させない）
 * @returns 行を付け替えた相手（引き継ぐグループでは、新しいオーナー）
 */
async function leaveGroup(
  tx: DbTransaction,
  userId: string,
  { groupId, outcome, isMember, choice, others }: GroupPlan,
  state: GroupEncryption,
  holders: ReadonlySet<string> | undefined,
  now: Date
): Promise<string> {
  const candidates = others.map((member) => ({ ...member, holdsKey: holders?.has(member.userId) ?? true }))
  // オーナーのいない壊れたグループでは、参加が一番古い人に付け替える
  const owners = candidates.filter(({ role }) => role === "owner")
  const newOwner =
    outcome === "transfer"
      ? chooseSuccessor(candidates, choice)
      : chooseSuccessor(owners.length > 0 ? owners : candidates.map((member) => ({ ...member, holdsKey: true })), undefined)
  if (!newOwner) throw new Error("行を付け替える相手がいません")

  for (const table of [items, tags, shoppingLists]) {
    await tx
      .update(table)
      .set({ userId: newOwner })
      .where(and(eq(table.groupId, groupId), eq(table.userId, userId)))
  }
  if (outcome === "transfer") {
    await tx
      .update(groupMembers)
      .set({ role: "owner" })
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, newOwner)))
  }
  if (!isMember) return newOwner
  if (state.encryptionStartedAt) {
    const memberIds = [userId, ...others.map((member) => member.userId)]
    // 最後の人であることは、知らせて 7 日たっている（shouldPostpone）
    await expelMember(tx, state, memberIds, userId, now, { allowLastKeyHolder: true })
  } else {
    await tx.delete(groupMembers).where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)))
  }
  return newOwner
}

/**
 * 本人の足した、ほかの人のリストの商品を、リストの持ち主に合わせる。前に消したグループから個人のリストになったものと、
 * この実行で消したグループの分も含むので、全部のグループの後に 1 回だけ流す
 */
async function alignListItemOwners(tx: DbTransaction, userId: string): Promise<void> {
  await tx
    .update(listItems)
    .set({ userId: sql`${shoppingLists.userId}` })
    .from(shoppingLists)
    .where(
      and(
        eq(shoppingLists.id, listItems.listId),
        eq(listItems.userId, userId),
        sql`${shoppingLists.userId} IS DISTINCT FROM ${userId}`
      )
    )
}

/**
 * ログイン履歴と、アドレスを変えた記録（#462）を、利用者の ID を外し、今のアドレスの HMAC に替えて残す（D7）。
 * CHECK があるので 1 文で替える
 */
async function detachLoginHistory(tx: DbTransaction, userId: string): Promise<void> {
  const owner = {
    userId: null,
    emailHash: sql`(SELECT ${users.emailHash} FROM ${users} WHERE ${users.id} = ${userId})`,
  }
  await tx.update(loginEvents).set(owner).where(eq(loginEvents.userId, userId))
  await tx.update(emailChanges).set(owner).where(eq(emailChanges.userId, userId))
}

/**
 * 最後の確かめ。利用者を消すと cascade で消える行に、ほかの人と共有しているものが残っていれば、例外にして全部戻す
 * （付け替えの漏れで、ほかの人のデータを消さないため）
 */
async function assertNothingShared(tx: DbTransaction, userId: string): Promise<void> {
  const one = { one: sql`1` }
  for (const table of [items, tags, shoppingLists]) {
    const rows = await tx
      .select(one)
      .from(table)
      .where(and(eq(table.userId, userId), isNotNull(table.groupId)))
      .limit(1)
    if (rows.length > 0) throw new Error("グループに、退会する人の行が残っています")
  }
  const inOthersLists = await tx
    .select(one)
    .from(listItems)
    .innerJoin(shoppingLists, eq(shoppingLists.id, listItems.listId))
    .where(and(eq(listItems.userId, userId), sql`${shoppingLists.userId} IS DISTINCT FROM ${userId}`))
    .limit(1)
  if (inOthersLists.length > 0) throw new Error("ほかの人のリストに、退会する人の商品が残っています")
  const memberships = await tx.select(one).from(groupMembers).where(eq(groupMembers.userId, userId)).limit(1)
  if (memberships.length > 0) throw new Error("退会する人が、グループに残っています")
}

function decryptEmail(raw: string | null): string | null {
  if (raw === null) return null
  try {
    return readEncryptedValue(users.email, raw)
  } catch (error) {
    // メールだけをあきらめ、退会は止めない
    if (error instanceof EncryptedValueError) return null
    throw error
  }
}
