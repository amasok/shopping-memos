import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook } from "@testing-library/react"
import { httpStatusOf } from "@/lib/trpcError"
import { SYNC_PROTOCOL_VERSION } from "@/shared/schemas/sync"
import { trpc } from "../client"
import { errorPageFetch } from "../errorPageFetch"
import { TRPCProvider } from "../provider"

/**
 * JSON でないエラーの応答（#311）の境界を壊しにいくテスト
 */

const useClient = () => renderHook(() => trpc.useUtils().client, { wrapper: TRPCProvider }).result.current
const pull = (client: ReturnType<typeof useClient>) =>
  client.sync.pull.query({ protocolVersion: SYNC_PROTOCOL_VERSION, cursor: undefined })
const caught = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (cause: unknown) => cause
  )

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal("fetch", fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe("JSON でないエラーの応答の境界", () => {
  it.each([
    ["content-type も本文もない", () => new Response(null, { status: 503 })],
    ["本文が空の text/plain", () => new Response("", { status: 500, headers: { "content-type": "text/plain" } })],
    ["5xx の上の端（599）のページ", () => new Response("<html>", { status: 599, headers: { "content-type": "text/html" } })],
  ])("%s 5xx でも、HTTP の状態が読める", async (_label, respond) => {
    const response = respond()
    fetchMock.mockImplementation(async () => response.clone())
    const error = await caught(pull(useClient()))
    expect(httpStatusOf(error)).toBe(response.status)
  })

  it("バッチでまとめて送った呼び出しは、全部が HTTP の状態を読める", async () => {
    fetchMock.mockImplementation(async () => new Response("Bad Gateway", { status: 502 }))
    const client = useClient()

    const errors = await Promise.all([caught(pull(client)), caught(pull(client)), caught(pull(client))])

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(errors.map(httpStatusOf)).toEqual([502, 502, 502])
  })

  it.each([401, 403, 429, 499])("%i のページは替えずに、そのまま返す", async (status) => {
    const page = new Response("<html>", { status, headers: { "content-type": "text/html" } })
    fetchMock.mockResolvedValue(page)

    const response = await errorPageFetch("/api/trpc/sync.pull")

    expect(response).toBe(page)
    expect(await response.text()).toBe("<html>")
  })

  it("呼び出しの中止（signal）などの指定は、そのまま fetch に渡す", async () => {
    fetchMock.mockResolvedValue(Response.json({}))
    const init = { method: "POST", signal: new AbortController().signal }

    await errorPageFetch("/api/trpc/sync.push", init)

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/trpc/sync.push", init)
  })
})
