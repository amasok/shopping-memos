import { beforeAll, describe, expect, it, vi } from "vitest"
import { CLIENT_ONLY_QUERY_NAMES, completedHistoryHref, listDetailHref, newListHref, SHARED_PASTE_HREF } from "@/lib/routes"

/** Service Worker がプリキャッシュの HTML を返すときに無視するクエリ（#388） */
interface Options {
  precacheOptions: { ignoreURLParametersMatching: RegExp[] }
}
const h = vi.hoisted(() => ({ options: null as unknown, order: [] as string[] }))
vi.mock("serwist", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Serwist: class {
    constructor(options: unknown) {
      h.options = options
    }
    addEventListeners() {
      h.order.push("serwist")
    }
  },
}))

// 変数で渡し、sw.ts を tsconfig.json の型の検査に入れない（webworker の型が DOM の型とぶつかる。sw.ts は tsconfig.sw.json で見る）
const SW_MODULE = "@/app/sw"
let ignored: RegExp[]
type Listener = (event: unknown) => void
const listeners: [string, Listener][] = []
const dispatch = (type: string, event: unknown) => listeners.filter(([t]) => t === type).forEach(([, run]) => run(event))
beforeAll(async () => {
  const add = vi.spyOn(self, "addEventListener").mockImplementation((type: string, run: unknown) => {
    h.order.push(type)
    listeners.push([type, run as Listener])
  })
  await vi.importActual(SW_MODULE)
  add.mockRestore()
  ignored = (h.options as Options).precacheOptions.ignoreURLParametersMatching
})
const isIgnored = (name: string) => ignored.some((pattern) => pattern.test(name))
/** 無視するクエリを除いた URL（プリキャッシュの照合に使う形） */
const precacheUrl = (href: string) => {
  const url = new URL(href, "https://example.com")
  for (const name of [...url.searchParams.keys()]) if (isIgnored(name)) url.searchParams.delete(name)
  return url.pathname + url.search
}

describe("Service Worker が無視するクエリ", () => {
  it("画面のクエリ名の一覧にあるものは、どれも無視する", () => {
    expect(CLIENT_ONLY_QUERY_NAMES).toEqual(expect.arrayContaining(["id", "groupId", "itemIds", "itemId", "completed"]))
    expect(CLIENT_ONLY_QUERY_NAMES.filter((name) => !isIgnored(name))).toEqual([])
  })

  it("画面の URL は、クエリが付いてもプリキャッシュのページに当たる", () => {
    expect(precacheUrl(newListHref({ itemIds: ["a", "b"], groupId: "g1" }))).toBe("/lists/new")
    expect(precacheUrl("/lists/new?itemId=a")).toBe("/lists/new")
    expect(precacheUrl(completedHistoryHref("l1"))).toBe("/history")
    expect(precacheUrl(listDetailHref("l1"))).toBe("/lists/detail")
    expect(precacheUrl(SHARED_PASTE_HREF)).toBe("/lists/paste")
    expect(precacheUrl("/lists?utm_source=x&fbclid=y")).toBe("/lists")
  })

  it("認証のクエリと、名前の一部だけが同じクエリは無視しない", () => {
    for (const name of ["callbackUrl", "reauth", "xid", "ids", "itemIdsX", "_rsc"]) expect(isIgnored(name), name).toBe(false)
  })
})

describe("共有を受ける登録（#493。openspec の share-in）", () => {
  const navigation = (text: string, over: object = {}) => {
    const form = new FormData()
    form.set("text", text)
    return {
      request: {
        method: "POST",
        mode: "navigate",
        destination: "document",
        url: `${self.location.origin}/share`,
        formData: async () => form,
        ...over,
      },
      respondWith: vi.fn(),
    }
  }
  const ask = () => {
    const port = { postMessage: vi.fn() }
    dispatch("message", { data: { type: "TAKE_SHARED_TEXT" }, ports: [port] })
    return port.postMessage.mock.calls[0][0]
  }

  it("Serwist より先に登録する（先に応答を決め、サーバーへ流さない）", () => {
    expect(h.order.indexOf("fetch")).toBeGreaterThanOrEqual(0)
    expect(h.order.indexOf("fetch")).toBeLessThan(h.order.indexOf("serwist"))
  })

  it("共有の POST に自分で応答し、通信をせず、尋ねられたら 1 回だけ渡す", async () => {
    const fetch_ = vi.spyOn(globalThis, "fetch")
    const event = navigation("牛乳")
    dispatch("fetch", event)
    expect(event.respondWith).toHaveBeenCalledTimes(1)
    expect((await event.respondWith.mock.calls[0][0]).status).toBe(303)
    // 返す先のない問いでは、文を失わない
    dispatch("message", { data: { type: "TAKE_SHARED_TEXT" }, ports: [] })
    expect(ask()).toMatchObject({ text: "牛乳" })
    expect(ask()).toBeNull()
    expect(fetch_).not.toHaveBeenCalled()
    fetch_.mockRestore()
  })

  it("ほかの通信には触らない", () => {
    for (const over of [{ method: "GET" }, { mode: "cors" }, { url: `${self.location.origin}/lists` }]) {
      const event = navigation("牛乳", over)
      dispatch("fetch", event)
      expect(event.respondWith).not.toHaveBeenCalled()
    }
  })
})
