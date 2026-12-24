import { db } from "@/infrastructure/db/drizzle/client"
import { canStartGroupEncryption } from "@/infrastructure/env/switches"
import { policies } from "@/infrastructure/rate-limit/policies"
import { GroupKeyService } from "@/modules/e2ee/application/services/GroupKeyService"
import { GroupMigrationService } from "@/modules/e2ee/application/services/GroupMigrationService"
import { IdentityKeyService } from "@/modules/e2ee/application/services/IdentityKeyService"
import { DrizzleGroupKeyRepository } from "@/modules/e2ee/infrastructure/DrizzleGroupKeyRepository"
import {
  completeGroupEncryptionInputSchema,
  groupKeysExpectedUserInputSchema,
  groupKeysGetStateInputSchema,
  groupPendingRowsInputSchema,
  groupReencryptInputSchema,
  registerIdentityInputSchema,
  rewrapAfterResetInputSchema,
  rotateGroupKeyInputSchema,
  saveSelfWrapInputSchema,
  startGroupEncryptionInputSchema,
} from "@/shared/schemas/groupKeys"
import { assertExpectedUser } from "../middleware/expectedUser"
import { rateLimit } from "../middleware/rateLimit"
import { protectedProcedure, router } from "../server"
import { withClientErrors } from "./e2eeErrors"

const repository = new DrizzleGroupKeyRepository(db)
const identityKeyService = new IdentityKeyService({ repository })
const groupKeyService = new GroupKeyService({
  repository,
  // on のときだけ、新しく切り替えを始められる。切り替わったグループには効かない（design.md の D8）
  canStart: () => canStartGroupEncryption(),
})
const groupMigrationService = new GroupMigrationService({ repository })

const keyProcedure = protectedProcedure.use(rateLimit(policies.e2eeGroupKeys, "user"))
const migrationProcedure = protectedProcedure.use(rateLimit(policies.e2eeMigration, "user"))

/**
 * グループの鍵のルーター（#300）。利用者は ctx で決め、グループのメンバーかどうかは、サービスがロックの中で確かめる。
 * 入力の authKey・identityProof・accessValue は鍵を持つことの証しなので、ログ・エラーに出さない。
 * query は入力が URL に載るので、証しを受け取る手続きは、読むだけの pendingRows も mutation にする
 */
export const groupKeysRouter = router({
  /** 公開鍵の組の登録（authKey が要る） */
  registerIdentity: keyProcedure.input(registerIdentityInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(identityKeyService.registerIdentity(ctx.userId, input))
  }),

  /** グループの鍵の状態。メンバーにだけ返す */
  getState: protectedProcedure.input(groupKeysGetStateInputSchema).query(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(groupKeyService.getState(ctx.userId, input.groupId))
  }),

  /** 自分の公開鍵の組と、自分の包み。消えたグループの分も返す */
  listMyWraps: protectedProcedure.input(groupKeysExpectedUserInputSchema).query(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return identityKeyService.listMyWraps(ctx.userId)
  }),

  /** 平文のグループの切り替えを始める */
  start: keyProcedure.input(startGroupEncryptionInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(groupKeyService.start(ctx.userId, input))
  }),

  /** まだ平文の、グループの行と名前 */
  pendingRows: migrationProcedure.input(groupPendingRowsInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(groupMigrationService.pendingRows(ctx.userId, input, input.limit))
  }),

  /** 端末が暗号化した値で、平文の行を書き換える。書けない行は飛ばして件数で返す */
  reencrypt: migrationProcedure.input(groupReencryptInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(groupMigrationService.reencrypt(ctx.userId, input, input.rows))
  }),

  /** 平文の行が 0 件なら切り替え済みにする。残っていれば E2EE_MIGRATION_INCOMPLETE */
  complete: migrationProcedure.input(completeGroupEncryptionInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(groupMigrationService.complete(ctx.userId, input))
  }),

  /** 鍵の入れ替え */
  rotate: keyProcedure.input(rotateGroupKeyInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(groupKeyService.rotate(ctx.userId, input))
  }),

  /** 受け取った鍵を、自分の DK で包み直したものを置く */
  saveSelfWrap: keyProcedure.input(saveSelfWrapInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(groupKeyService.saveSelfWrap(ctx.userId, input))
  }),

  /** 作り直しの後に、写しの鍵を新しい DK で包んで登録する */
  rewrapAfterReset: keyProcedure.input(rewrapAfterResetInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(groupKeyService.rewrapAfterReset(ctx.userId, input))
  }),
})
