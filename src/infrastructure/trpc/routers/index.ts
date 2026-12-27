import { router } from "../server"
import { identityRouter } from "./identity"
import { catalogRouter } from "./catalog"
import { syncRouter } from "./sync"
import { e2eeRouter } from "./e2ee"
import { groupKeysRouter } from "./groupKeys"
import { groupInvitesRouter } from "./groupInvites"
import { groupAgentsRouter } from "./groupAgents"
import { accountDeletionRouter } from "./accountDeletion"
import { emailChangeRouter } from "./emailChange"
import { notificationsRouter } from "./notifications"
import { mcpTokensRouter } from "./mcpTokens"

/**
 * アプリケーションルーター
 * 全コンテキストのルーターを統合
 */
export const appRouter = router({
  identity: identityRouter,
  catalog: catalogRouter,
  sync: syncRouter,
  e2ee: e2eeRouter,
  groupKeys: groupKeysRouter,
  groupInvites: groupInvitesRouter,
  groupAgents: groupAgentsRouter,
  accountDeletion: accountDeletionRouter,
  emailChange: emailChangeRouter,
  notifications: notificationsRouter,
  mcpTokens: mcpTokensRouter,
})

/**
 * アプリケーションルーターの型
 * クライアント側で型推論に使用
 */
export type AppRouter = typeof appRouter
