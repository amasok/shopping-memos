/// <reference lib="esnext" />
/// <reference lib="webworker" />
import { Serwist, type PrecacheEntry, type SerwistGlobalConfig } from "serwist"
import { CLIENT_ONLY_QUERY_NAMES } from "@/lib/routes"
import { isStaleAppCache } from "@/lib/sw/config"
import { handlePush, openNotices, PUSH_SUPPORT_MESSAGE, type PushScope } from "@/lib/sw/pushMessages"
import { createShareInbox, isShareNavigation, TAKE_SHARED_TEXT_MESSAGE } from "@/lib/sw/shareInbox"
import { SKIP_WAITING_MESSAGE, USER_DB_VERSION, USER_DB_VERSION_MESSAGE } from "@/lib/sw/version"
import { runtimeCaching } from "@/lib/sw/runtime-caching"

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined
  }
}

declare const self: ServiceWorkerGlobalScope

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  // 新しい SW は waiting で待ち、利用者が［更新］を選んだとき（SKIP_WAITING）に有効にする。
  // kill switch のビルドは sw-kill.ts が配信されるので、自動で skipWaiting する
  skipWaiting: false,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching,
  // プリキャッシュの HTML にユーザー固有のデータは入らない。画面のクエリ（/lists/detail?id=… など。@/lib/routes）が違っても
  // 同じシェルを返す。既定の utm_ / fbclid も維持する
  precacheOptions: {
    ignoreURLParametersMatching: [/^utm_/, /^fbclid$/, ...CLIENT_ONLY_QUERY_NAMES.map((name) => new RegExp(`^${name}$`))],
  },
  fallbacks: {
    entries: [
      {
        url: "/~offline",
        matcher: ({ request }) => request.destination === "document",
      },
    ],
  },
})

// 現在のバージョン以外の sm- キャッシュだけを削除する（他のキャッシュには触れない）
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(names.filter(isStaleAppCache).map((n) => caches.delete(n)))
      )
  )
})

self.addEventListener("message", (event) => {
  if (event.data?.type === SKIP_WAITING_MESSAGE) {
    void self.skipWaiting()
  }
  if (event.data?.type === USER_DB_VERSION_MESSAGE) event.ports[0]?.postMessage(USER_DB_VERSION)
  if (event.data?.type === PUSH_SUPPORT_MESSAGE) event.ports[0]?.postMessage(true)
})

// ほかのアプリの「共有」（#493）。Serwist より先に登録し、サーバーに送らずにここで受ける
const shareInbox = createShareInbox(self.location.origin)

self.addEventListener("fetch", (event) => {
  if (isShareNavigation(event.request, self.location.origin)) event.respondWith(shareInbox.receive(event.request))
})

self.addEventListener("message", (event) => {
  // 返す先がなければ渡せないので、文を消さない
  const port = event.data?.type === TAKE_SHARED_TEXT_MESSAGE ? event.ports[0] : undefined
  port?.postMessage(shareInbox.take())
})

const pushScope: PushScope = {
  showNotification: (title, options) => self.registration.showNotification(title, options),
  listWindows: () => self.clients.matchAll({ type: "window", includeUncontrolled: true }),
  openWindow: (path) => self.clients.openWindow(path),
}

self.addEventListener("push", (event) => {
  event.waitUntil(handlePush(pushScope, () => event.data?.text() ?? null))
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  event.waitUntil(openNotices(pushScope))
})

serwist.addEventListeners()
