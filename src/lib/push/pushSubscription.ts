import { ask } from "@/lib/sw/ask"
import { PUSH_SUPPORT_MESSAGE, type ShownNotificationData } from "@/lib/sw/pushMessages"
import { isTrpcCode } from "@/lib/trpcError"
import { pushApi } from "./pushApi"

/**
 * この端末のプッシュの購読（#376 の design D6）
 *
 * 購読はブラウザに 1 つだけで、利用者が替わっても残る。だれがオンにしたかを pushOwner に置き、
 * 違う人の購読は releaseDevicePush で解く。await の間に利用者が替わりうるので、変える直前に pushOwner を見直す
 */

export const PUSH_OWNER_KEY = "pushOwner"

const RELEASE_TIMEOUT_MS = 3_000
/** unsubscribe の時間を残すため、サーバーを待つのはここまで */
const SERVER_RELEASE_TIMEOUT_MS = 2_000
const WORKER_ANSWER_TIMEOUT_MS = 3_000

/**
 * - blocked: ブラウザで断っている
 * - stopped: オンにしたのに購読が消えていて、購読し直せなかった
 * - needs-install: iPhone・iPad で、ホーム画面のアプリから開いていない
 * - outdated: プッシュを受けられない前の版の Service Worker が動いている
 */
export type PushStatus = "on" | "off" | "blocked" | "stopped" | "needs-install" | "unsupported" | "outdated"

/** この端末の状態。target は、オンにできるときだけある */
export interface DevicePush {
  status: PushStatus
  target: {
    registration: ServiceWorkerRegistration
    publicKey: string
    /** 調べたときの pushOwner。解除に失敗した前の人の印なら、今の人が引き継いでよい */
    owner: string | null
  } | null
}

function readOwner(): string | null {
  try {
    return localStorage.getItem(PUSH_OWNER_KEY)
  } catch {
    return null
  }
}

function clearOwner(userId: string): void {
  try {
    if (localStorage.getItem(PUSH_OWNER_KEY) === userId) localStorage.removeItem(PUSH_OWNER_KEY)
  } catch {
    // 読めない端末では、オンにできていない
  }
}

/** 終わったら true、失敗したか timeoutMs を過ぎたら、待つのをやめて false */
function succeedsWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    const finish = (isOk: boolean) => {
      clearTimeout(timer)
      resolve(isOk)
    }
    work.then(
      () => finish(true),
      () => finish(false)
    )
  })
}

/** SW が登録されていない間は ready が終わらないので、今の登録を読む */
async function currentRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null
  return (await navigator.serviceWorker.getRegistration()) ?? null
}

const currentSubscription = async (registration: ServiceWorkerRegistration | null) =>
  (await registration?.pushManager?.getSubscription()) ?? null

const unsubscribe = (subscription: PushSubscription) => subscription.unsubscribe().catch(() => false)

/** セッションがもうなければ、登録も一緒に消えているので、失敗とは数えない */
async function releaseFromServer(subscription: PushSubscription): Promise<void> {
  try {
    await pushApi.release(subscription.endpoint)
  } catch (error) {
    if (!isTrpcCode(error, "UNAUTHORIZED")) throw error
  }
}

async function closeNotifications(
  registration: ServiceWorkerRegistration | null,
  isTarget: (notification: Notification) => boolean = () => true
): Promise<void> {
  const shown = (await registration?.getNotifications?.()) ?? []
  for (const notification of shown.filter(isTarget)) notification.close()
}

/**
 * 端末の通知欄に残った通知のうち、until より前に出たものを閉じる。ホーム画面のアイコンの印も、これで消える。
 * 時刻を持たない、前の版の Service Worker が出した通知も閉じる
 */
export async function closeShownNotifications(until: number): Promise<void> {
  await closeNotifications(
    await currentRegistration(),
    ({ data }) => ((data as Partial<ShownNotificationData> | null)?.shownAt ?? 0) < until
  )
}

export interface ReleaseOptions {
  /** 今だれかがログインしているか。していなければ、サーバーの登録はセッションと一緒に消えているので、尋ねない */
  isSignedIn: boolean
  /** true なら、その人が入り直しているので、そこでやめる */
  abortIf?: () => boolean
}

const releasing = new Map<string, Promise<void>>()

/**
 * その人がオンにした購読を解く。ほかの人がオンにし直していれば、何もしない。3 秒までで戻り、失敗しても投げない。
 * 途中で失敗したら pushOwner を残すので、次の起動（inspectDevicePush）でやり直す
 */
export function releaseDevicePush(userId: string, options: ReleaseOptions): Promise<void> {
  if (readOwner() !== userId) return Promise.resolve()
  const running = releasing.get(userId)
  if (running) return running
  const work = release(userId, options).catch(() => {
    // エラーに送り先の URL が入りうるので、中身は出さない
    console.error("Failed to release the push subscription")
  })
  const waited = succeedsWithin(work, RELEASE_TIMEOUT_MS).then(() => {
    releasing.delete(userId)
  })
  releasing.set(userId, waited)
  return waited
}

async function release(userId: string, { isSignedIn, abortIf }: ReleaseOptions): Promise<void> {
  const isStopped = () => readOwner() !== userId || (abortIf?.() ?? false)
  const registration = await currentRegistration()
  const subscription = await currentSubscription(registration)
  if (isStopped()) return
  const isReleased =
    !subscription || !isSignedIn || (await succeedsWithin(releaseFromServer(subscription), SERVER_RELEASE_TIMEOUT_MS))
  if (isStopped()) return
  const isUnsubscribed = !subscription || (await unsubscribe(subscription))
  await closeNotifications(registration)
  if (isReleased && isUnsubscribed) clearOwner(userId)
}

function toBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64Url.replace(/-/g, "+").replace(/_/g, "/"))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

/** 今の公開鍵で作った購読か。鍵を替えた後の古い購読には送れない */
function usesKey(subscription: PushSubscription, publicKey: string): boolean {
  const used = subscription.options?.applicationServerKey
  // 作ったときの鍵を教えないブラウザでは、今のものとみなす
  if (!used) return true
  const [usedBytes, bytes] = [new Uint8Array(used), toBytes(publicKey)]
  return usedBytes.length === bytes.length && usedBytes.every((byte, i) => byte === bytes[i])
}

function subscribe({ registration, publicKey }: NonNullable<DevicePush["target"]>): Promise<PushSubscription> {
  return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(publicKey) })
}

async function register(subscription: PushSubscription, userId: string): Promise<void> {
  const { endpoint, keys } = subscription.toJSON()
  await pushApi.register({
    endpoint: endpoint ?? "",
    p256dh: keys?.p256dh ?? "",
    auth: keys?.auth ?? "",
    expectedUserId: userId,
  })
}

/** iPad の Safari は Mac と名乗るので、触れる画面かどうかで見分ける */
function isIos(): boolean {
  const { userAgent, maxTouchPoints } = navigator
  return /iPad|iPhone|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)
}

function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true
  )
}

const supportsPush = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window

/**
 * この端末の状態を調べ、ずれを直す。起動とセッションの入れ替わりのたびに呼ぶ。
 * 前の人の購読は解き、本人がオンにしていれば、今のセッションに登録し直す。
 * この環境でプッシュを使えなければ null（設定に何も出さない）。許可は求めない
 */
export async function inspectDevicePush(userId: string): Promise<DevicePush | null> {
  const owner = readOwner()
  // サーバーに鍵がなくても、前の人の購読は解く
  if (owner !== null && owner !== userId) await releaseDevicePush(owner, { isSignedIn: true })
  const { publicKey } = await pushApi.config()
  if (!publicKey) return null
  const cannot = (status: PushStatus): DevicePush => ({ status, target: null })
  if (isIos() && !isStandalone()) return cannot("needs-install")
  if (!supportsPush()) return cannot("unsupported")
  const registration = await currentRegistration()
  if (!registration?.active) return null
  if (Notification.permission === "denied") return cannot("blocked")
  if ((await ask(registration.active, { type: PUSH_SUPPORT_MESSAGE }, WORKER_ANSWER_TIMEOUT_MS)) !== true) {
    return cannot("outdated")
  }
  const target = { registration, publicKey, owner: readOwner() }
  return { status: target.owner === userId ? await resume(userId, target) : "off", target }
}

/** オンにしている本人の購読を、今のセッションに登録し直す。消えていれば購読し直す */
async function resume(userId: string, target: NonNullable<DevicePush["target"]>): Promise<PushStatus> {
  const isOwner = () => readOwner() === userId
  const existing = await currentSubscription(target.registration)
  let subscription = existing
  if (!existing || !usesKey(existing, target.publicKey)) {
    // 許可がないと、押していないのに許可の画面が出る
    if (Notification.permission !== "granted") return "stopped"
    if (!isOwner()) return "off"
    if (existing) await unsubscribe(existing)
    subscription = await subscribe(target).catch(() => null)
  }
  if (!subscription) return "stopped"
  const isNew = subscription !== existing
  if (!isOwner()) {
    // 購読し直している間に、オフにしたか利用者が替わった
    if (isNew && readOwner() === null) await unsubscribe(subscription)
    return "off"
  }
  try {
    await register(subscription, userId)
  } catch {
    // 前からの購読なら、サーバーの登録も残っている。新しい購読は届かないので、次の起動でやり直せるように解く
    if (!isNew) return "on"
    await unsubscribe(subscription)
    return "stopped"
  }
  if (isOwner()) return "on"
  // 登録している間に、オフにしたか利用者が替わった。後から着いた登録を残さない
  if (readOwner() === null) await releaseFromServer(subscription).catch(() => {})
  return "off"
}

/**
 * 端末をオンにする。Safari は、押した処理の中ですぐ購読しないと断るので、購読の前に何も待たない。
 * 許可されなければ、"blocked"（断られた）か "off"（閉じただけ）。登録できなければ、購読を解いて例外にする。
 * 調べた後に、別のタブでほかの人がオンにしていたら、その購読と印に触らず例外にする
 */
export async function enableDevicePush(
  userId: string,
  target: NonNullable<DevicePush["target"]>
): Promise<"on" | "off" | "blocked"> {
  const assertNotTaken = () => {
    const owner = readOwner()
    if (owner !== null && owner !== userId && owner !== target.owner) throw new Error("Push is owned by another user")
  }
  assertNotTaken()
  let subscription: PushSubscription
  try {
    subscription = await subscribe(target).catch((error: unknown) => resubscribe(target, error))
  } catch (error) {
    if (Notification.permission === "denied") return "blocked"
    if (Notification.permission === "default") return "off"
    throw error
  }
  assertNotTaken()
  try {
    // サーバーに登録する前に書く。書けないまま登録すると、次の利用者のときに解けない
    localStorage.setItem(PUSH_OWNER_KEY, userId)
    await register(subscription, userId)
  } catch (error) {
    assertNotTaken()
    await unsubscribe(subscription)
    clearOwner(userId)
    throw error
  }
  return "on"
}

/** 違う鍵で作った購読が残っていると、購読できない。解いてからやり直す */
async function resubscribe(
  target: NonNullable<DevicePush["target"]>,
  error: unknown
): Promise<PushSubscription> {
  const existing = await currentSubscription(target.registration)
  if (!existing || usesKey(existing, target.publicKey)) throw error
  await unsubscribe(existing)
  return subscribe(target)
}

/**
 * 端末をオフにする。サーバーの登録と購読のどちらかを消せれば、もう届かない。どちらも消せなければ false。
 * 別のタブでほかの人がオンにしていたら、その購読に触らず false
 */
export async function disableDevicePush(userId: string): Promise<boolean> {
  const isTaken = () => ![null, userId].includes(readOwner())
  const subscription = await currentSubscription(await currentRegistration())
  if (isTaken()) return false
  if (subscription) {
    const isReleased = await succeedsWithin(releaseFromServer(subscription), SERVER_RELEASE_TIMEOUT_MS)
    if (isTaken()) return false
    const isUnsubscribed = await unsubscribe(subscription)
    if (!isReleased && !isUnsubscribed) return false
  }
  clearOwner(userId)
  return true
}
