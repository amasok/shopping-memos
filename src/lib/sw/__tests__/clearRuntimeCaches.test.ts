import { afterEach, describe, expect, it, vi } from "vitest"
import { clearRuntimeCaches } from "../clearRuntimeCaches"

/**
 * ランタイムキャッシュの消去（#62 O9 の D3）。jsdom に caches がないので差し替える
 */
afterEach(() => {
  vi.unstubAllGlobals()
})

describe("clearRuntimeCaches", () => {
  it("pages・rsc・images だけを消し、fonts とプリキャッシュは残す", async () => {
    const names = new Set(["sm-v2-pages", "sm-v2-rsc", "sm-v2-images", "sm-v2-fonts", "serwist-precache-v2"])
    vi.stubGlobal("caches", {
      delete: vi.fn(async (name: string) => names.delete(name)),
    })
    await clearRuntimeCaches()
    expect([...names].sort()).toEqual(["serwist-precache-v2", "sm-v2-fonts"])
  })

  it("1 つ消せなくてもほかは消す", async () => {
    const deleted: string[] = []
    vi.stubGlobal("caches", {
      delete: vi.fn(async (name: string) => {
        if (name === "sm-v2-pages") throw new Error("boom")
        deleted.push(name)
        return true
      }),
    })
    await expect(clearRuntimeCaches()).resolves.toBeUndefined()
    expect(deleted.sort()).toEqual(["sm-v2-images", "sm-v2-rsc"])
  })

  it("Cache Storage がなければ何もしない", async () => {
    vi.stubGlobal("caches", undefined)
    await expect(clearRuntimeCaches()).resolves.toBeUndefined()
  })
})
