import { USER_DB_VERSION_MESSAGE, SKIP_WAITING_MESSAGE, USER_DB_VERSION } from "./version"

/**
 * 古い Service Worker が動いている間は、ユーザー DB を新しい形にしない（#299 の段階 4）
 *
 * 新しい SW は、利用者が［更新］を押すまで待つ。その間、プリキャッシュにあるページは前の版のアプリで開き、
 * ほかのページは新しいアプリで開く。前の版のアプリは、新しい版の DB も開けてしまい、`e1.` の値を平文として
 * ほかの行に写すので、その値は解けなくなる。そこで、新しいアプリは、ユーザー DB を開く前に SW を新しくする。
 * 切り替わると、前の版のタブはリロードされ、前の版の HTML も配られなくなる
 */

const ANSWER_TIMEOUT_MS = 3_000
const RETRY_MS = 1_000

/** この SW が、今のユーザー DB の形を知っているか（前の版の SW は答えない） */
function knowsUserDb(worker: ServiceWorker): Promise<boolean> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel()
    const finish = (known: boolean) => {
      clearTimeout(timer)
      port1.close()
      resolve(known)
    }
    const timer = setTimeout(() => finish(false), ANSWER_TIMEOUT_MS)
    port1.onmessage = (event) => finish(Number(event.data) >= USER_DB_VERSION)
    worker.postMessage({ type: USER_DB_VERSION_MESSAGE }, [port2])
  })
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** SW がないか、今のユーザー DB の形を知っている SW になるまで待つ。前の版なら新しくする */
export async function replaceOldServiceWorker(container: ServiceWorkerContainer): Promise<void> {
  for (;;) {
    const registration = await container.getRegistration()
    const active = registration?.active
    if (!registration || !active || (await knowsUserDb(active))) return
    if (registration.waiting) registration.waiting.postMessage({ type: SKIP_WAITING_MESSAGE })
    else if (!registration.installing) {
      // オフラインでは update が失敗する。解除するとアプリを開けなくなるので、つながるまで待つ
      const updated = await registration.update().then(
        () => true,
        () => false
      )
      if (updated && !registration.waiting && !registration.installing) {
        // 答えが遅れただけの今の版を解除しないよう、もう一度聞く
        if (await knowsUserDb(active)) return
        await registration.unregister()
      }
    }
    await sleep(RETRY_MS)
  }
}

let ready = false
let pending: Promise<void> | null = null

/** ユーザー DB を開く前に待つもの。待たなくてよければ null */
export function waitForCurrentServiceWorker(): Promise<void> | null {
  if (ready || typeof navigator === "undefined" || !navigator.serviceWorker) return null
  pending ??= replaceOldServiceWorker(navigator.serviceWorker)
    // SW を使えない環境（プライベートの窓など）では、前の版の SW もない
    .catch(() => {})
    .then(() => {
      ready = true
    })
  return pending
}
