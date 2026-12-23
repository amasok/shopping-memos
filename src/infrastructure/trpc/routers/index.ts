import { router } from "../server"
import { identityRouter } from "./identity"
import { catalogRouter } from "./catalog"
import { syncRouter } from "./sync"
import { e2eeRouter } from "./e2ee"
import { groupKeysRouter } from "./groupKeys"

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
})

/**
 * アプリケーションルーターの型
 * クライアント側で型推論に使用
 */
export type AppRouter = typeof appRouter
