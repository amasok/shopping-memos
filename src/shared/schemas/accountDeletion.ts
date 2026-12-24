import { z } from "./z"
import { idSchema } from "./common"
import { userIdSchema } from "./groupKeys"

/** 1 回の退会の申し込みで選べるグループの数 */
export const MAX_GROUP_CHOICES = 100
/** 1 回の申し込みで「読めなくなる」と確かめられるグループの数（オーナーでないグループも入るので、選べる数より多い） */
export const MAX_CONFIRMED_GROUPS = 1000

/** オーナーのグループの行き先。account_deletions.group_choices の中身（#360 の design D2） */
export const groupChoiceSchema = z.discriminatedUnion("action", [
  z.object({ groupId: idSchema, action: z.literal("transfer"), successorId: userIdSchema }),
  z.object({ groupId: idSchema, action: z.literal("delete") }),
])
export type GroupChoice = z.infer<typeof groupChoiceSchema>

export const groupChoicesSchema = z.array(groupChoiceSchema).max(MAX_GROUP_CHOICES)

/** 申し込みを断るときの符号（TRPCError の message）。どのグループのことかは、画面が preview を読み直して示す */
export const ACCOUNT_DELETION_ERRORS = {
  /** 同じグループを 2 回選んでいる */
  choiceDuplicated: "ACCOUNT_DELETION_CHOICE_DUPLICATED",
  /** オーナーでないグループ（ないグループも同じ）を選んでいる */
  groupNotOwned: "ACCOUNT_DELETION_GROUP_NOT_OWNED",
  /** 引き継ぐ相手が、今のほかのメンバーでない */
  successorNotMember: "ACCOUNT_DELETION_SUCCESSOR_NOT_MEMBER",
  /** ほかのメンバーがいるオーナーのグループに、選んでいないものがある */
  choiceMissing: "ACCOUNT_DELETION_CHOICE_MISSING",
  /** 鍵を持つ最後の人である残るグループに、確かめていないものがある */
  keyLossUnconfirmed: "ACCOUNT_DELETION_KEY_LOSS_UNCONFIRMED",
} as const
export type AccountDeletionErrorCode = (typeof ACCOUNT_DELETION_ERRORS)[keyof typeof ACCOUNT_DELETION_ERRORS]

/**
 * expectedUserId は画面が思っている利用者。別のタブで利用者が替わったのに気づいていない画面が、
 * 今の利用者の退会を申し込んだり取り消したりしないように、省略を許さない
 */
export const requestAccountDeletionInputSchema = z
  .object({
    choices: groupChoicesSchema,
    confirmedKeyLossGroupIds: z.array(idSchema).max(MAX_CONFIRMED_GROUPS),
    expectedUserId: userIdSchema,
  })
  .strict()

export const cancelAccountDeletionInputSchema = z.object({ expectedUserId: userIdSchema }).strict()

export const groupDepartureNoticeInputSchema = z.object({ groupId: idSchema }).strict()
