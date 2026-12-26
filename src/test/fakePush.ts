import { vi } from "vitest"
import { PUSH_SUPPORT_MESSAGE } from "@/lib/sw/pushMessages"

/** ブラウザのプッシュ（#376）の代わり。jsdom には Service Worker・PushManager・Notification がない */

/** 65 バイトの公開鍵の形の値（本物の鍵ではない） */
export const fakePublicKey = (fill: number) => Buffer.concat([Buffer.of(4), Buffer.alloc(64, fill)]).toString("base64url")

export class FakePushBrowser {
  permission: NotificationPermission = "granted"
  /** 許可の画面で選ぶ答え */
  answer: NotificationPermission = "granted"
  subscription: ReturnType<FakePushBrowser["create"]> | null = null
  /** false なら、プッシュを受けられない前の版の SW */
  isSupportedWorker = true
  isRegistered = true
  unsubscribeResult: () => Promise<boolean> = async () => true
  readonly shown: { close: ReturnType<typeof vi.fn>; data: unknown }[] = [{ close: vi.fn(), data: null }]
  readonly container = new EventTarget()
  private count = 0

  readonly subscribe = vi.fn(async ({ applicationServerKey }: { applicationServerKey: Uint8Array }) => {
    if (this.permission === "default") this.permission = this.answer
    if (this.permission !== "granted") throw new DOMException("denied", "NotAllowedError")
    const key = Buffer.from(applicationServerKey).toString("base64url")
    if (this.subscription && this.subscription.key !== key) throw new DOMException("other key", "InvalidStateError")
    this.subscription ??= this.create(key)
    return this.subscription as unknown as PushSubscription
  })

  private create(key: string) {
    const endpoint = `https://fcm.googleapis.com/fcm/send/${++this.count}`
    const subscription = {
      key,
      endpoint,
      options: { applicationServerKey: new Uint8Array(Buffer.from(key, "base64url")).buffer },
      toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
      unsubscribe: vi.fn(async () => {
        const isDone = await this.unsubscribeResult()
        if (isDone && this.subscription === subscription) this.subscription = null
        return isDone
      }),
    }
    return subscription
  }

  /** 前に購読した状態にする */
  seed(key: string) {
    return (this.subscription = this.create(key))
  }

  get registration() {
    return {
      active: {
        postMessage: ({ type }: { type: string }, [port]: MessagePort[]) => {
          if (type === PUSH_SUPPORT_MESSAGE && this.isSupportedWorker) port.postMessage(true)
        },
      },
      pushManager: { subscribe: this.subscribe, getSubscription: async () => this.subscription },
      getNotifications: async () => this.shown,
    }
  }

  install(): void {
    const getPermission = () => this.permission
    vi.stubGlobal("PushManager", class {})
    vi.stubGlobal("Notification", {
      get permission() {
        return getPermission()
      },
      requestPermission: vi.fn(),
    })
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    Object.assign(this.container, { getRegistration: async () => (this.isRegistered ? this.registration : undefined) })
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: this.container })
  }

  uninstall(): void {
    vi.unstubAllGlobals()
    Reflect.deleteProperty(navigator, "serviceWorker")
  }
}
