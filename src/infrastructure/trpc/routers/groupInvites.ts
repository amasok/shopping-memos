import { sendGroupInviteMail } from "@/infrastructure/auth/groupInviteMail"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { db } from "@/infrastructure/db/drizzle/client"
import { toRateLimitKey } from "@/infrastructure/rate-limit/client-ip"
import { policies } from "@/infrastructure/rate-limit/policies"
import { GroupInviteService } from "@/modules/e2ee/application/services/GroupInviteService"
import { GroupQrService } from "@/modules/e2ee/application/services/GroupQrService"
import { DrizzleGroupInviteRepository } from "@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository"
import {
  approveRequestInputSchema,
  cancelInviteInputSchema,
  closeQrInputSchema,
  createQrInputSchema,
  declineInviteInputSchema,
  groupInvitesExpectedUserInputSchema,
  groupInvitesOfGroupInputSchema,
  inviteByEmailInputSchema,
  joinByQrInputSchema,
  openQrInputSchema,
  rejectRequestInputSchema,
  requestJoinInputSchema,
  requestRekeyInputSchema,
} from "@/shared/schemas/groupInvites"
import { assertExpectedUser } from "../middleware/expectedUser"
import { rateLimit } from "../middleware/rateLimit"
import { protectedProcedure, router } from "../server"
import { withClientErrors } from "./e2eeErrors"

const repository = new DrizzleGroupInviteRepository(db)
const inviteService = new GroupInviteService({
  repository,
  sendMail: sendGroupInviteMail,
  hashEmail: (email) => {
    const hash = emailLookupHash(email)
    // 入力のスキーマが正規化しているので、ここには来ない
    if (!hash) throw new Error("招待には正規化したメールアドレスを渡してください")
    return hash
  },
})
const qrService = new GroupQrService({ repository })

const changeProcedure = protectedProcedure.use(rateLimit(policies.e2eeGroupKeys, "user"))
const qrReaderProcedure = protectedProcedure.use(rateLimit(policies.groupQr, "ip"))

/**
 * 暗号化したグループの招待と参加のルーター（#300。design-invite.md）。利用者は ctx で決め、メンバー・オーナー・招待された人か
 * どうかは、サービスがロックの中で確かめる。証し・QR の照合の値・アドレスは、ログ・エラーに出さない。
 * query は入力が URL に載るので、照合の値を受け取る手続きは、読むだけの openQr も mutation にする
 */
export const groupInvitesRouter = router({
  /** メールで招待する。もう一度招待すると期限を延ばす。mail は、メールを送れたか */
  invite: protectedProcedure
    .use(rateLimit(policies.groupInvite, "user"))
    .input(inviteByEmailInputSchema)
    .mutation(({ input, ctx }) => {
      assertExpectedUser(ctx, input)
      return withClientErrors(inviteService.invite(ctx.userId, input, toRateLimitKey(ctx.clientIp ?? "unknown")))
    }),

  /** 有効な招待の一覧（オーナーだけ） */
  list: protectedProcedure.input(groupInvitesOfGroupInputSchema).query(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(inviteService.list(ctx.userId, input.groupId))
  }),

  cancel: changeProcedure.input(cancelInviteInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(inviteService.cancel(ctx.userId, input))
  }),

  /** 自分のアドレスあての招待 */
  listReceived: protectedProcedure.input(groupInvitesExpectedUserInputSchema).query(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return inviteService.listReceived(ctx.userId)
  }),

  /** 招待された人の、参加の申し込み。承認されるまでメンバーにはならない */
  requestJoin: changeProcedure.input(requestJoinInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(inviteService.requestJoin(ctx.userId, input))
  }),

  /** 招待された人が断る */
  decline: changeProcedure.input(declineInviteInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(inviteService.decline(ctx.userId, input.inviteId))
  }),

  /** 鍵をなくしたメンバーの、渡し直しの申し込み */
  requestRekey: changeProcedure.input(requestRekeyInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(inviteService.requestRekey(ctx.userId, input))
  }),

  /** 自分が承認できる申し込みの一覧 */
  listRequests: protectedProcedure.input(groupInvitesOfGroupInputSchema).query(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return inviteService.listRequests(ctx.userId, input.groupId)
  }),

  approve: changeProcedure.input(approveRequestInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(inviteService.approve(ctx.userId, input))
  }),

  reject: changeProcedure.input(rejectRequestInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(inviteService.reject(ctx.userId, input))
  }),

  /** QR を作る。前の QR は使えなくなる */
  createQr: changeProcedure.input(createQrInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(qrService.create(ctx.userId, input))
  }),

  closeQr: changeProcedure.input(closeQrInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(qrService.close(ctx.userId, input))
  }),

  /** 読んだ QR の、グループの鍵の包みと名前 */
  openQr: qrReaderProcedure.input(openQrInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(qrService.open(ctx.userId, input.lookupValue))
  }),

  /** QR で参加する（すでにメンバーなら、鍵を受け取り直す） */
  joinByQr: qrReaderProcedure.input(joinByQrInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(qrService.join(ctx.userId, input))
  }),
})
