import { db } from "@/infrastructure/db/drizzle/client"
import { DrizzleGroupInviteRepository } from "@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository"
import { accountDeletionEnvironment } from "@/modules/identity/domain/services/accountDeletionPolicy"
import { DrizzleAccountDeletionRepository } from "@/modules/identity/infrastructure/repositories/DrizzleAccountDeletionRepository"
import { NotificationListService } from "@/modules/notifications/application/services/NotificationListService"
import { DrizzleNotificationRepository } from "@/modules/notifications/infrastructure/DrizzleNotificationRepository"
import { MAX_LISTED_NOTICES, markNoticesReadInputSchema } from "@/shared/schemas/notifications"
import { assertExpectedUser } from "../middleware/expectedUser"
import { protectedProcedure, router } from "../server"

const repository = new DrizzleNotificationRepository(db)
const invites = new DrizzleGroupInviteRepository(db)
const deletions = new DrizzleAccountDeletionRepository(db, () => accountDeletionEnvironment(process.env.VERCEL_ENV))
const listService = new NotificationListService({
  repository,
  pending: {
    requests: (userId, groupIds, now) => invites.findApprovableKinds(userId, groupIds, now),
    hasInvite: async (userId, now) =>
      (await invites.listReceivedInvites(userId, now)).some(({ requested }) => !requested),
    keyLossGroupIds: (userId, groupIds) => deletions.findKeyLossGroupIds(userId, groupIds),
  },
})

/** お知らせのルーター（#376）。どれもログイン中の本人の行だけを扱う（利用者は ctx で決める） */
export const notificationsRouter = router({
  /** 新しい順に 50 件と、まだ見ていない件数（対応が済んだものは数えない） */
  list: protectedProcedure.query(({ ctx }) => listService.list(ctx.userId, MAX_LISTED_NOTICES, new Date())),

  /** 一覧で見たものを、見たことにする。ほかの人の行や、ない行は、何もせず成功する（有無を分からせない） */
  markRead: protectedProcedure.input(markNoticesReadInputSchema).mutation(async ({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return { updated: await repository.markRead(ctx.userId, input.notices, new Date()) }
  }),
})
