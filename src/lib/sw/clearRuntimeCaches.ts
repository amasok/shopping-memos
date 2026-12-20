import { CACHE_NAMES } from "./config"

/**
 * SW のランタイムキャッシュのうち、ユーザーのデータが入りうるもの（#62 O9 の D3）。
 * フォント（CACHE_NAMES.fonts）とプリキャッシュ（Serwist の名前。アプリシェル）は残す
 */
export const USER_RUNTIME_CACHE_NAMES = [CACHE_NAMES.pages, CACHE_NAMES.rsc, CACHE_NAMES.images] as const

/**
 * ログアウト・違うユーザーのログイン・セッション切れの後始末で、ランタイムキャッシュを消す。
 * Cache Storage がない（SW のない環境・テスト）ときは何もしない。消せなかったキャッシュは飛ばす
 */
export async function clearRuntimeCaches(): Promise<void> {
  if (typeof caches === "undefined") return
  await Promise.all(USER_RUNTIME_CACHE_NAMES.map((name) => caches.delete(name).catch(() => false)))
}
