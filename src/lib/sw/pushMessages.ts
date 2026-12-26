import type { PushCategory } from "@/modules/notifications/domain/notificationKinds"
import { getAppBranding } from "@/lib/appEnv"
import { NOTICES_PATH } from "@/lib/routes"
import { ask, type MessageTarget } from "./ask"

/**
 * プッシュを受けたときの通知と、押したときの動き（#376 の design D8）。
 * Service Worker に大きな依存を入れないよう、ここには小さな表と処理だけを置く
 */

/** ページが SW に、プッシュを受けられるかを聞く。受けられる版は true を返し、前の版は答えない */
export const PUSH_SUPPORT_MESSAGE = "PUSH_SUPPORT"
/** SW が開いている画面に、新しいお知らせが来たと伝える */
export const NOTICES_CHANGED_MESSAGE = "NOTICES_CHANGED"
/** SW が開いている画面に、お知らせの画面へ移るよう頼む。画面は、受けたらすぐ答えを返す */
export const OPEN_NOTICES_MESSAGE = "OPEN_NOTICES"

const OPEN_ANSWER_TIMEOUT_MS = 1_000

/** ロック画面でほかの人が見ることもあるので、安全のお知らせ・立場の変化・エージェントの操作は、中身を書かない */
const TITLES: Record<PushCategory, string> = {
  join_request: "グループへの参加の申し込みが届いています",
  rekey_request: "グループの鍵の渡し直しを頼まれています",
  invite: "グループへの招待が届いています",
  group: "グループについてのお知らせがあります",
  safety: "アカウントについての大事なお知らせがあります",
  agent: "外部のエージェントが買い物メモに書き込みました",
}
const UNKNOWN_TITLE = "新しいお知らせがあります"
const UNKNOWN_TAG = "notice"

/** 今の TypeScript の型には renotify がない */
interface PushNotificationOptions extends NotificationOptions {
  renotify?: boolean
}

function parseCategory(body: string | null): PushCategory | null {
  try {
    const category = (JSON.parse(body ?? "null") as { c?: unknown } | null)?.c
    return typeof category === "string" && Object.hasOwn(TITLES, category) ? (category as PushCategory) : null
  } catch {
    return null
  }
}

/** 本文から通知を決める。使うのは区分だけで、読めない・知らない区分なら決まった文にする */
export function notificationFor(body: string | null): { title: string; options: PushNotificationOptions } {
  const category = parseCategory(body)
  return {
    title: category ? TITLES[category] : UNKNOWN_TITLE,
    options: {
      icon: getAppBranding().icon192,
      // 同じ区分の通知は 1 つに置き換わる。置き換えは鳴らないので、大事なものと、
      // 送る側で 1 時間に 1 回までにしているエージェントの操作だけ鳴らし直す
      tag: category ?? UNKNOWN_TAG,
      renotify: category === "safety" || category === "agent",
    },
  }
}

/** 通知に持たせる値。画面が、お知らせを読んだ後に出た通知を閉じないために見る */
export interface ShownNotificationData {
  shownAt: number
}

export interface AppWindow extends MessageTarget {
  focus(): Promise<unknown>
}

/** 処理に使う Service Worker の機能（単体のテストで差し替える） */
export interface PushScope {
  showNotification(title: string, options: NotificationOptions): Promise<void>
  /** 開いているアプリの画面。最後に使っていたものから順 */
  listWindows(): Promise<readonly AppWindow[]>
  openWindow(path: string): Promise<unknown>
}

/** 通知を必ず 1 つ出す（出さない Service Worker は、ブラウザに許可を取り消される）。開いている画面には合図を送る */
export async function handlePush(scope: PushScope, readBody: () => string | null): Promise<void> {
  let body: string | null = null
  try {
    body = readBody()
  } catch {
    // 読めない中身は、決まった文で出す
  }
  const { title, options } = notificationFor(body)
  const signal = scope
    .listWindows()
    .then((windows) => windows.forEach((window) => window.postMessage({ type: NOTICES_CHANGED_MESSAGE }, [])))
    // 合図が届かなくても、画面は次に戻ったときに読み直す
    .catch(() => {})
  const data: ShownNotificationData = { shownAt: Date.now() }
  await Promise.all([scope.showNotification(title, { ...options, data }), signal])
}

/**
 * お知らせの画面を開く。開いている画面があれば、そこで移ってもらう。答えない（前の版の画面など）か、画面がなければ新しく開く。
 * focus の後の openWindow はブラウザに断られるので、どちらか 1 つだけを呼ぶ
 */
export async function openNotices(scope: PushScope): Promise<void> {
  const [window] = await scope.listWindows()
  if (window && (await ask(window, { type: OPEN_NOTICES_MESSAGE }, OPEN_ANSWER_TIMEOUT_MS)) === true) {
    await window.focus()
    return
  }
  await scope.openWindow(NOTICES_PATH)
}
