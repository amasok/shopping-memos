import { CACHE_PREFIX } from "./config"

export function isSwEnabled(): boolean {
  return process.env.NEXT_PUBLIC_SW_ENABLED !== "false"
}

/**
 * Service Worker を止めているビルドか（段階 1 の NEXT_PUBLIC_SW_ENABLED=false か、段階 2 の SW_KILL_SWITCH=true）。
 * 段階 2 の変数はブラウザの側では読めないので、サーバーとビルドだけで使う
 */
export function isServiceWorkerStopped(): boolean {
  return process.env.SW_KILL_SWITCH === "true" || !isSwEnabled()
}

/** kill switch 段階 1: 既存の登録をすべて解除し、sm- / serwist- のキャッシュを削除する */
export async function unregisterAllServiceWorkers(): Promise<void> {
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    const regs = await navigator.serviceWorker.getRegistrations()
    await Promise.all(regs.map((r) => r.unregister()))
  }
  if (typeof caches !== "undefined") {
    const names = await caches.keys()
    await Promise.all(
      names
        .filter((n) => n.startsWith("sm-") || n.startsWith("serwist-"))
        .map((n) => caches.delete(n))
    )
  }
}

export { CACHE_PREFIX }
