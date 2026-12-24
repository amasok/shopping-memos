import { beforeAll, describe, expect, it, vi } from "vitest"
import { CLIENT_ONLY_QUERY_NAMES, completedHistoryHref, listDetailHref, newListHref } from "@/lib/routes"

/** Service Worker がプリキャッシュの HTML を返すときに無視するクエリ（#388） */
interface Options {
  precacheOptions: { ignoreURLParametersMatching: RegExp[] }
}
const h = vi.hoisted(() => ({ options: null as unknown }))
vi.mock("serwist", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Serwist: class {
    constructor(options: unknown) {
      h.options = options
    }
    addEventListeners() {}
  },
}))

// 変数で渡し、sw.ts を tsconfig.json の型の検査に入れない（webworker の型が DOM の型とぶつかる。sw.ts は tsconfig.sw.json で見る）
const SW_MODULE = "@/app/sw"
let ignored: RegExp[]
beforeAll(async () => {
  await vi.importActual(SW_MODULE)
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
    expect(precacheUrl("/lists?utm_source=x&fbclid=y")).toBe("/lists")
  })

  it("認証のクエリと、名前の一部だけが同じクエリは無視しない", () => {
    for (const name of ["callbackUrl", "reauth", "xid", "ids", "itemIdsX", "_rsc"]) expect(isIgnored(name), name).toBe(false)
  })
})
