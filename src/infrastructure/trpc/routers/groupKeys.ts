import { db } from "@/infrastructure/db/drizzle/client"
import { policies } from "@/infrastructure/rate-limit/policies"
import { GroupKeyService } from "@/modules/e2ee/application/services/GroupKeyService"
import { IdentityKeyService } from "@/modules/e2ee/application/services/IdentityKeyService"
import { DrizzleGroupKeyRepository } from "@/modules/e2ee/infrastructure/DrizzleGroupKeyRepository"
import {
  groupKeysExpectedUserInputSchema,
  groupKeysGetStateInputSchema,
  registerIdentityInputSchema,
  rewrapAfterResetInputSchema,
  rotateGroupKeyInputSchema,
  saveSelfWrapInputSchema,
} from "@/shared/schemas/groupKeys"
import { rateLimit } from "../middleware/rateLimit"
import { protectedProcedure, router } from "../server"

const repository = new DrizzleGroupKeyRepository(db)
const identityKeyService = new IdentityKeyService({ repository })
const groupKeyService = new GroupKeyService({ repository })

const keyProcedure = protectedProcedure.use(rateLimit(policies.e2eeGroupKeys, "user"))

/**
 * グループの鍵のルーター（#300）。利用者は ctx で決め、グループのメンバーかどうかは、サービスがロックの中で確かめる。
 * 入力の authKey・accessValue は鍵を持つことの証しなので、ログ・エラーに出さない。
 * query は入力が URL に載るので、証しを受け取る手続きは mutation にする
 */
export const groupKeysRouter = router({
  /** 公開鍵の組の登録（authKey が要る） */
  registerIdentity: keyProcedure.input(registerIdentityInputSchema).mutation(({ input, ctx }) => {
    return identityKeyService.registerIdentity(ctx.userId, input)
  }),

  /** グループの鍵の状態。メンバーにだけ返す */
  getState: protectedProcedure.input(groupKeysGetStateInputSchema).query(({ input, ctx }) => {
    return groupKeyService.getState(ctx.userId, input.groupId)
  }),

  /** 自分の公開鍵の組と、自分の包み。消えたグループの分も返す */
  listMyWraps: protectedProcedure.input(groupKeysExpectedUserInputSchema).query(({ ctx }) => {
    return identityKeyService.listMyWraps(ctx.userId)
  }),

  /** 鍵の入れ替え */
  rotate: keyProcedure.input(rotateGroupKeyInputSchema).mutation(({ input, ctx }) => {
    return groupKeyService.rotate(ctx.userId, input)
  }),

  /** 受け取った鍵を、自分の DK で包み直したものを置く */
  saveSelfWrap: keyProcedure.input(saveSelfWrapInputSchema).mutation(({ input, ctx }) => {
    return groupKeyService.saveSelfWrap(ctx.userId, input)
  }),

  /** 作り直しの後に、写しの鍵を新しい DK で包んで登録する */
  rewrapAfterReset: keyProcedure.input(rewrapAfterResetInputSchema).mutation(({ input, ctx }) => {
    return groupKeyService.rewrapAfterReset(ctx.userId, input)
  }),
})
