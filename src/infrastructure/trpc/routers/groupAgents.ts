import { TRPCError } from "@trpc/server"
import { db } from "@/infrastructure/db/drizzle/client"
import { isMcpServerOn } from "@/infrastructure/env/switches"
import { policies } from "@/infrastructure/rate-limit/policies"
import { GroupAgentsService } from "@/modules/e2ee/application/services/GroupAgentsService"
import { DrizzleGroupInviteRepository } from "@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository"
import {
  groupAgentsAccessInputSchema,
  groupAgentsOfGroupInputSchema,
  setGroupAgentsDeleteInputSchema,
} from "@/shared/schemas/groupAgents"
import { RATE_LIMITED_MESSAGE, rateLimit } from "../middleware/rateLimit"
import { protectedProcedure, router } from "../server"

const service = new GroupAgentsService({
  repository: new DrizzleGroupInviteRepository(db),
  isServerOn: () => isMcpServerOn(),
})

const changeProcedure = protectedProcedure.use(rateLimit(policies.e2eeGroupKeys, "user"))

/**
 * グループの商品を外部のエージェントに使わせる設定のルーター（#428）。利用者は ctx で決め、メンバー・オーナーかどうかと
 * 通行の値は、サービスがロックの中で確かめる。止める側（オフ）は急げるほうがよいので、回数を数えない
 */
export const groupAgentsRouter = router({
  /** 状態と自分の許可。まだの人の ID は、オーナーにだけ返す */
  get: protectedProcedure.input(groupAgentsOfGroupInputSchema).query(({ input, ctx }) => {
    return service.get(ctx.userId, input.groupId)
  }),

  /** オンにする（オーナーだけ） */
  enable: changeProcedure.input(groupAgentsAccessInputSchema).mutation(({ input, ctx }) => {
    return service.enable(ctx.userId, input)
  }),

  /** 本人が許可する */
  allow: changeProcedure.input(groupAgentsAccessInputSchema).mutation(({ input, ctx }) => {
    return service.allow(ctx.userId, input)
  }),

  /** オフにし、全員の許可を消す（オーナーだけ） */
  disable: protectedProcedure.input(groupAgentsOfGroupInputSchema).mutation(({ input, ctx }) => {
    return service.disable(ctx.userId, input.groupId)
  }),

  /** 「削除も許す」を変える（オーナーだけ）。オンにするときだけ、回数を数える */
  setDelete: protectedProcedure.input(setGroupAgentsDeleteInputSchema).mutation(async ({ input, ctx }) => {
    if (input.allowed && !(await policies.e2eeGroupKeys.check(ctx.userId)).ok) {
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: RATE_LIMITED_MESSAGE })
    }
    return service.setDelete(ctx.userId, input)
  }),
})
