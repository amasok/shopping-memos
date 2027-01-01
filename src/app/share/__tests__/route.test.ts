// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import * as route from "../route"

/** サーバーに届いた共有（#493。openspec の share-in「サーバーに届いた共有は読まずに画面へ移す」） */
describe("POST /share", () => {
  it("本文も送り元も読まずに、文の入らない固定の URL へ 303 で移し、残さない", async () => {
    const console_ = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")]
    // 何かを読もうとしたら失敗する Request
    const request = new Proxy({} as Request, {
      get: (_, key) => {
        throw new Error(`${String(key)} を読んだ`)
      },
    })
    const response = await (route.POST as (request: Request) => Response | Promise<Response>)(request)
    expect(response.status).toBe(303)
    expect(response.headers.get("Location")).toBe("/lists/paste?from=share")
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect([...response.headers.keys()].sort()).toEqual(["cache-control", "location"])
    expect(await response.text()).toBe("")
    for (const spy of console_) expect(spy).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })

  it("POST だけを受ける（GET だと文が URL に入る）", () => {
    expect(Object.keys(route)).toEqual(["POST"])
  })
})
