import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PUSH_OWNER_KEY } from "@/lib/push/pushSubscription"
import { FakePushBrowser, fakePublicKey } from "@/test/fakePush"
import { cleanupUserDevice, lockUserDevice } from "../deviceCleanup"

/** 後始末で、プッシュの購読も解く（#376 の 3.5） */
const api = vi.hoisted(() => ({ config: vi.fn(), register: vi.fn(), release: vi.fn(async () => ({ success: true })) }))
vi.mock("@/lib/push/pushApi", () => ({ pushApi: api }))

const A = "user-a"
let browser: FakePushBrowser

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(PUSH_OWNER_KEY, A)
  browser = new FakePushBrowser()
  browser.install()
  browser.seed(fakePublicKey(1))
  vi.stubGlobal("caches", { delete: async () => true })
  api.release.mockClear()
})
afterEach(() => {
  browser.uninstall()
  vi.restoreAllMocks()
})

describe("後始末とプッシュの購読", () => {
  it.each([
    ["ログアウト", () => cleanupUserDevice(A, { locks: null, ifLeft: "recount" }), 0],
    ["違うユーザーのログイン", () => cleanupUserDevice(A, { locks: null, isSignedIn: true }), 1],
    ["送っていない変更を残したセッション切れ", () => lockUserDevice(A), 0],
  ])("%s で購読を解く。サーバーの登録を消すのは、だれかがログインしているときだけ", async (_name, run, released) => {
    await run()
    expect(browser.subscription).toBeNull()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
    expect(api.release).toHaveBeenCalledTimes(released)
  })

  it("同期のロックを取れなくても、購読を解く", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    await cleanupUserDevice(A, { locks: { request: () => Promise.reject(new Error("x")) } })
    expect(browser.subscription).toBeNull()
  })

  it("本人が入り直していれば、解かない", async () => {
    await cleanupUserDevice(A, { locks: null, abortIf: () => true })
    expect(browser.subscription).not.toBeNull()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe(A)
  })
})
