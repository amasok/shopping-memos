import { ACCOUNT_DELETION_ERRORS, type AccountDeletionErrorCode, type GroupChoice } from "@/shared/schemas/accountDeletion"

/** 退会の決まり（#360 の design D1〜D5）。純粋関数だけを置く */

/** 申し込みから実行してよくなるまでの猶予。鍵を持つ最後の人だと知らせたときの延期も同じ長さ */
export const ACCOUNT_DELETION_GRACE_MS = 7 * 24 * 60 * 60 * 1000

export function executeAfterFrom(now: Date): Date {
  return new Date(now.getTime() + ACCOUNT_DELETION_GRACE_MS)
}

/** 申し込みを受けた環境（VERCEL_ENV。なければ local）。今の環境と違う申し込みは、読みも実行もしない */
export function accountDeletionEnvironment(vercelEnv: string | undefined): string {
  return vercelEnv || "local"
}

/**
 * グループの行き先
 * - delete: グループを消す
 * - transfer: 残し、オーナーを引き継ぐ
 * - leave: 残し、抜けるだけ（オーナーでない。前に抜けていて、足した行だけが残る場合も）
 */
export type GroupOutcome = "delete" | "transfer" | "leave"

/**
 * 実行の時のメンバーで、グループの行き先を決める。
 * 本人のほかにメンバーがいなければ、残してもだれも入れないので消す。「消す」の選択は、今もオーナーのときだけ使う。
 * 選んでいないオーナーのグループは引き継ぐ（足し忘れや、申し込みの後の変化で、ほかの人のデータを消さないため）
 */
export function decideGroupOutcome({
  isOwner,
  otherMemberCount,
  choice,
}: {
  isOwner: boolean
  otherMemberCount: number
  choice: GroupChoice | undefined
}): GroupOutcome {
  if (otherMemberCount === 0) return "delete"
  if (!isOwner) return "leave"
  return choice?.action === "delete" ? "delete" : "transfer"
}

export interface SuccessorCandidate {
  userId: string
  joinedAt: Date
  /** 鍵を持つ人か（平文のグループでは全員 true） */
  holdsKey: boolean
}

function joinedEarlier(a: SuccessorCandidate, b: SuccessorCandidate): number {
  return a.joinedAt.getTime() - b.joinedAt.getTime() || (a.userId < b.userId ? -1 : 1)
}

/**
 * 引き継ぐ相手。選んだ人が今もメンバーならその人。いなければ、鍵を持つ人、それもいなければ全員のうち、
 * 参加が一番古い人（同じ時刻なら ID の順）。candidates は本人を除いた今のメンバーで、空なら null
 */
export function chooseSuccessor(
  candidates: readonly SuccessorCandidate[],
  choice: GroupChoice | undefined
): string | null {
  const chosen = choice?.action === "transfer" ? choice.successorId : undefined
  if (chosen !== undefined && candidates.some(({ userId }) => userId === chosen)) return chosen
  const holders = candidates.filter(({ holdsKey }) => holdsKey)
  const [first] = [...(holders.length > 0 ? holders : candidates)].sort(joinedEarlier)
  return first?.userId ?? null
}

/**
 * このグループのために実行を延ばすか。残るグループで本人が鍵を持つ最後の人なのに、
 * 残る人にまだ知らせていないときだけ延ばす（知らせたグループでは二度と延ばさない）
 */
export function shouldPostpone(
  group: { groupId: string; outcome: GroupOutcome; isLastKeyHolder: boolean },
  warnedGroupIds: readonly string[]
): boolean {
  return group.outcome !== "delete" && group.isLastKeyHolder && !warnedGroupIds.includes(group.groupId)
}

/** 申し込む時の、本人がメンバーであるグループ */
export interface DepartingGroup {
  groupId: string
  isOwner: boolean
  /** 本人を除いた今のメンバー */
  otherMemberIds: readonly string[]
  isLastKeyHolder: boolean
}

/** 残るグループのうち、本人が鍵を持つ最後の人で、残る人が読めなくなりうるもの */
export function findKeyLossGroups<T extends DepartingGroup>(groups: readonly T[], choices: readonly GroupChoice[]): T[] {
  return groups.filter((group) => {
    const choice = choices.find(({ groupId }) => groupId === group.groupId)
    const outcome = decideGroupOutcome({ isOwner: group.isOwner, otherMemberCount: group.otherMemberIds.length, choice })
    return outcome !== "delete" && group.isLastKeyHolder
  })
}

/** 申し込みを断る理由。なければ null。オーナーでないグループの中のことは、どの理由にも出さない */
export function findRequestProblem(
  groups: readonly DepartingGroup[],
  { choices, confirmedKeyLossGroupIds }: { choices: readonly GroupChoice[]; confirmedKeyLossGroupIds: readonly string[] }
): AccountDeletionErrorCode | null {
  const chosenIds = new Set(choices.map(({ groupId }) => groupId))
  if (chosenIds.size !== choices.length) return ACCOUNT_DELETION_ERRORS.choiceDuplicated
  const owned = new Map(groups.filter(({ isOwner }) => isOwner).map((group) => [group.groupId, group]))
  if (choices.some(({ groupId }) => !owned.has(groupId))) return ACCOUNT_DELETION_ERRORS.groupNotOwned
  const hasStranger = choices.some(
    (choice) => choice.action === "transfer" && !owned.get(choice.groupId)?.otherMemberIds.includes(choice.successorId)
  )
  if (hasStranger) return ACCOUNT_DELETION_ERRORS.successorNotMember
  const isMissing = [...owned.values()].some(
    ({ groupId, otherMemberIds }) => otherMemberIds.length > 0 && !chosenIds.has(groupId)
  )
  if (isMissing) return ACCOUNT_DELETION_ERRORS.choiceMissing
  const isUnconfirmed = findKeyLossGroups(groups, choices).some(
    ({ groupId }) => !confirmedKeyLossGroupIds.includes(groupId)
  )
  return isUnconfirmed ? ACCOUNT_DELETION_ERRORS.keyLossUnconfirmed : null
}
