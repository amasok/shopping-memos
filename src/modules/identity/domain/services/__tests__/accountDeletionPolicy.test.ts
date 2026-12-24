import { describe, expect, it } from "vitest"
import type { GroupChoice } from "@/shared/schemas/accountDeletion"
import {
  accountDeletionEnvironment,
  chooseSuccessor,
  decideGroupOutcome,
  executeAfterFrom,
  findKeyLossGroups,
  findRequestProblem,
  shouldPostpone,
  type DepartingGroup,
  type SuccessorCandidate,
} from "../accountDeletionPolicy"

const groupId = "11111111-1111-4111-8111-111111111111"
const transferTo = (successorId: string): GroupChoice => ({ groupId, action: "transfer", successorId })
const remove: GroupChoice = { groupId, action: "delete" }

describe("executeAfterFrom", () => {
  it("7 日後を返す", () => {
    expect(executeAfterFrom(new Date("2026-01-01T09:00:00Z"))).toEqual(new Date("2026-01-08T09:00:00Z"))
  })
})

describe("accountDeletionEnvironment", () => {
  it("VERCEL_ENV を返し、ないか空なら local", () => {
    expect(["production", "preview", undefined, ""].map(accountDeletionEnvironment)).toEqual([
      "production", "preview", "local", "local",
    ])
  })
})

describe("decideGroupOutcome", () => {
  it.each([
    ["ほかにメンバーがいないオーナーのグループは消す", true, 0, undefined, "delete"],
    ["ほかにメンバーがいなければ、引き継ぐと選んでいても消す", true, 0, transferTo("b"), "delete"],
    ["メンバーのいないグループ（本人の行だけが残る）は消す", false, 0, undefined, "delete"],
    ["「消す」を選んだグループは消す", true, 2, remove, "delete"],
    ["「引き継ぐ」を選んだグループは引き継ぐ", true, 2, transferTo("b"), "transfer"],
    ["選んでいないグループ（申し込みの後に作ったものなど）は引き継ぐ", true, 1, undefined, "transfer"],
    ["オーナーでないグループは抜けるだけ", false, 2, undefined, "leave"],
    ["オーナーでなくなったグループは、「消す」を選んでいても消さない", false, 2, remove, "leave"],
  ] as const)("%s", (_name, isOwner, otherMemberCount, choice, expected) => {
    expect(decideGroupOutcome({ isOwner, otherMemberCount, choice })).toBe(expected)
  })
})

describe("chooseSuccessor", () => {
  const member = (userId: string, day: number, holdsKey = true): SuccessorCandidate => ({
    userId,
    joinedAt: new Date(Date.UTC(2026, 0, day)),
    holdsKey,
  })

  it("選んだ人が今もメンバーなら、鍵待ちで参加が新しくてもその人", () => {
    expect(chooseSuccessor([member("c", 1), member("b", 9, false)], transferTo("b"))).toBe("b")
  })

  it("選んだ人が抜けていたら、先に参加した鍵待ちの人より、鍵を持つ人", () => {
    expect(chooseSuccessor([member("c", 1, false), member("e", 6), member("d", 5)], transferTo("b"))).toBe("d")
  })

  it("鍵を持つ人がいなければ、参加が一番古い人", () => {
    expect(chooseSuccessor([member("d", 5, false), member("c", 1, false)], undefined)).toBe("c")
  })

  it("同じ時刻に参加した人は ID の順", () => {
    expect(chooseSuccessor([member("d", 1), member("c", 1)], undefined)).toBe("c")
  })

  it("相手がいなければ null", () => {
    expect(chooseSuccessor([], transferTo("b"))).toBeNull()
  })
})

describe("shouldPostpone", () => {
  it.each([
    ["残るグループの最後の人で、知らせていなければ延ばす", "transfer", true, [], true],
    ["抜けるだけのグループでも延ばす", "leave", true, ["other"], true],
    ["知らせてあれば延ばさない", "transfer", true, ["other", groupId], false],
    ["最後の人でなければ延ばさない", "transfer", false, [], false],
    ["消すグループのことでは延ばさない", "delete", true, [], false],
  ] as const)("%s", (_name, outcome, isLastKeyHolder, warned, expected) => {
    expect(shouldPostpone({ groupId, outcome, isLastKeyHolder }, warned)).toBe(expected)
  })
})

describe("申し込みの確かめ", () => {
  const group = (over: Partial<DepartingGroup> = {}): DepartingGroup => ({
    groupId, isOwner: true, otherMemberIds: ["b"], isLastKeyHolder: false, ...over,
  })
  const other = "22222222-2222-4222-8222-222222222222"
  const problem = (groups: DepartingGroup[], choices: GroupChoice[], confirmed: string[] = []) =>
    findRequestProblem(groups, { choices, confirmedKeyLossGroupIds: confirmed })

  it.each<[string, DepartingGroup[], GroupChoice[], string[], string | null]>([
    ["グループがなければ、選ばずに申し込める", [], [], [], null],
    ["1 人のグループは選ばなくてよい", [group({ otherMemberIds: [] })], [], [], null],
    ["オーナーでないグループは選ばなくてよい", [group({ isOwner: false })], [], [], null],
    ["ほかのメンバーに引き継げる", [group()], [transferTo("b")], [], null],
    ["消すと選べる", [group()], [remove], [], null],
    ["選び漏れを断る", [group(), group({ groupId: other })], [remove], [], "ACCOUNT_DELETION_CHOICE_MISSING"],
    ["同じグループの 2 つの選択を断る", [group()], [remove, transferTo("b")], [], "ACCOUNT_DELETION_CHOICE_DUPLICATED"],
    ["オーナーでないグループの指定を断る", [group({ isOwner: false })], [remove], [], "ACCOUNT_DELETION_GROUP_NOT_OWNED"],
    ["入っていないグループの指定を断る", [], [remove], [], "ACCOUNT_DELETION_GROUP_NOT_OWNED"],
    ["メンバーでない相手を断る", [group()], [transferTo("x")], [], "ACCOUNT_DELETION_SUCCESSOR_NOT_MEMBER"],
    ["引き継ぐなら、鍵を持つ最後の人であることの確かめが要る", [group({ isLastKeyHolder: true })], [transferTo("b")], [other], "ACCOUNT_DELETION_KEY_LOSS_UNCONFIRMED"],
    ["抜けるだけのグループでも確かめが要る", [group({ isOwner: false, isLastKeyHolder: true })], [], [], "ACCOUNT_DELETION_KEY_LOSS_UNCONFIRMED"],
    ["確かめれば申し込める", [group({ isLastKeyHolder: true })], [transferTo("b")], [groupId], null],
    ["消すグループの鍵は確かめなくてよい", [group({ isLastKeyHolder: true })], [remove], [], null],
  ])("%s", (_name, groups, choices, confirmed, expected) => {
    expect(problem(groups, choices, confirmed)).toBe(expected)
  })

  it("残る人に知らせるのは、残るグループのうち鍵を持つ最後の人のものだけ", () => {
    const groups = [
      group({ isLastKeyHolder: true }),
      group({ groupId: other, isOwner: false, isLastKeyHolder: true }),
      group({ groupId: "alone", otherMemberIds: [], isLastKeyHolder: true }),
      group({ groupId: "shared", isOwner: false }),
    ]
    expect(findKeyLossGroups(groups, [remove]).map((g) => g.groupId)).toEqual([other])
    expect(findKeyLossGroups(groups, [transferTo("b")]).map((g) => g.groupId)).toEqual([groupId, other])
  })
})
