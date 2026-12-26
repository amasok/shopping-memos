import { TRPCError } from "@trpc/server"
import { resolveAuthEnv } from "@/infrastructure/auth/env"
import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"
import { db } from "@/infrastructure/db/drizzle/client"
import { policies } from "@/infrastructure/rate-limit/policies"
import { DrizzleGroupInviteRepository } from "@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository"
import { findUnansweredAgentGroupIds } from "@/modules/e2ee/infrastructure/groupAgents"
import { accountDeletionEnvironment } from "@/modules/identity/domain/services/accountDeletionPolicy"
import { DrizzleAccountDeletionRepository } from "@/modules/identity/infrastructure/repositories/DrizzleAccountDeletionRepository"
import { NotificationListService } from "@/modules/notifications/application/services/NotificationListService"
import { parsePushEndpoint } from "@/modules/notifications/domain/pushEndpoint"
import { DrizzleNotificationRepository } from "@/modules/notifications/infrastructure/DrizzleNotificationRepository"
import {
  currentPushEnvironment,
  DrizzlePushSubscriptionRepository,
} from "@/modules/notifications/infrastructure/DrizzlePushSubscriptionRepository"
import { currentVapidKeys, isValidPushKeys } from "@/modules/notifications/infrastructure/webPush"
import {
  listNoticesInputSchema,
  MAX_LISTED_NOTICES,
  markNoticesReadInputSchema,
  registerPushInputSchema,
  releasePushInputSchema,
} from "@/shared/schemas/notifications"
import { LOGIN_REQUIRED_MESSAGE } from "../error-format"
import { rateLimit } from "../middleware/rateLimit"
import { protectedProcedure, router } from "../server"

const repository = new DrizzleNotificationRepository(db)
const pushSubscriptions = new DrizzlePushSubscriptionRepository(db)
const invites = new DrizzleGroupInviteRepository(db)
const deletions = new DrizzleAccountDeletionRepository(db, () => accountDeletionEnvironment(process.env.VERCEL_ENV))
const listService = new NotificationListService({
  repository,
  pending: {
    requests: (userId, groupIds, now) => invites.findApprovableKinds(userId, groupIds, now),
    hasInvite: async (userId, now) =>
      (await invites.listReceivedInvites(userId, now)).some(({ requested }) => !requested),
    keyLossGroupIds: (userId, groupIds) => deletions.findKeyLossGroupIds(userId, groupIds),
    unansweredAgentGroupIds: (userId, groupIds) => findUnansweredAgentGroupIds(db, userId, groupIds),
  },
})

let endpointHasher: ((value: string) => string) | undefined

/** 最初に使うときに作る（モジュールの読み込みで環境変数を確かめると `next build` が落ちるため） */
function hashEndpoint(endpoint: URL): string {
  endpointHasher ??= createKeyedHasher(resolveAuthEnv(process.env).otpEventHmacKey, "pushEndpoint")
  return endpointHasher(endpoint.href)
}

/** お知らせのルーター（#376）。お知らせは、ログイン中の本人の行だけを扱う（利用者は ctx で決める） */
export const notificationsRouter = router({
  /** 新しい順に 50 件と、まだ見ていない件数（対応が済んだものは数えない） */
  list: protectedProcedure
    .input(listNoticesInputSchema)
    .query(({ ctx }) => listService.list(ctx.userId, MAX_LISTED_NOTICES, new Date())),

  /** 一覧で見たものを、見たことにする。ほかの人の行や、ない行は、何もせず成功する（有無を分からせない） */
  markRead: protectedProcedure.input(markNoticesReadInputSchema).mutation(async ({ input, ctx }) => {
    return { updated: await repository.markRead(ctx.userId, input.notices, new Date()) }
  }),

  /** プッシュの購読に使う公開鍵。この環境でプッシュを使えなければ null */
  pushConfig: protectedProcedure.query(() => ({ publicKey: currentVapidKeys()?.publicKey ?? null })),

  /** この端末を、今のセッションに結び付けて、プッシュの送り先にする */
  registerPush: protectedProcedure
    .use(rateLimit(policies.pushRegister, "user"))
    .input(registerPushInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { p256dh, auth } = input
      const endpoint = parsePushEndpoint(input.endpoint)
      if (!endpoint || !isValidPushKeys({ p256dh, auth })) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "この端末の通知には対応していません" })
      }
      if (!currentVapidKeys()) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "プッシュ通知を使えません" })
      }
      const isRegistered =
        ctx.sessionId !== undefined &&
        (await pushSubscriptions.register(
          { userId: ctx.userId, sessionId: ctx.sessionId },
          { endpoint: endpoint.href, p256dh, auth },
          { endpointHash: hashEndpoint(endpoint), environment: currentPushEnvironment(), now: new Date() }
        ))
      if (!isRegistered) throw new TRPCError({ code: "UNAUTHORIZED", message: LOGIN_REQUIRED_MESSAGE })
      return { success: true }
    }),

  /**
   * この端末の登録を消す。前の利用者の登録を、今の利用者の端末から消せるように、だれの登録かは確かめない
   * （送り先は推測できない値で、知っているのはその端末だけ）。なくても成功する
   */
  releasePush: protectedProcedure.input(releasePushInputSchema).mutation(async ({ input }) => {
    const endpoint = parsePushEndpoint(input.endpoint)
    if (endpoint) await pushSubscriptions.release(hashEndpoint(endpoint))
    return { success: true }
  }),
})
