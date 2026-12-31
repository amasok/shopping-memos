import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook } from "@testing-library/react"
import { SyncEngine } from "@/infrastructure/sync/SyncEngine"
import { ShoppingMemosDB } from "@/lib/db"
import { httpStatusOf } from "@/lib/trpcError"
import { SYNC_PROTOCOL_VERSION } from "@/shared/schemas/sync"
import { trpc } from "../client"
import { TRPCProvider } from "../provider"

/** JSON でないエラーの応答（ホスティングの障害のページなど）の扱い（#311） */
const page = (status: number) =>
  new Response("<!DOCTYPE html><title>Error</title>", { status, headers: { "content-type": "text/html" } })

const useClient = () => renderHook(() => trpc.useUtils().client, { wrapper: TRPCProvider }).result.current
const pull = (client: ReturnType<typeof useClient>) =>
  client.sync.pull.query({ protocolVersion: SYNC_PROTOCOL_VERSION, cursor: undefined })
const merge = (client: ReturnType<typeof useClient>) =>
  client.sync.merge.mutate({
    protocolVersion: SYNC_PROTOCOL_VERSION,
    data: { items: [], tags: [], lists: [], listItems: [], history: [] },
  })

let fetchMock: ReturnType<typeof vi.fn<() => Promise<Response>>>
beforeEach(() => {
  fetchMock = vi.fn<() => Promise<Response>>()
  vi.stubGlobal("fetch", fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe("JSON でないエラーの応答", () => {
  it.each([
    ["バッチの呼び出し", pull],
    ["単独の呼び出し（sync.merge）", merge],
  ])("%sで 5xx のページが返ったら、HTTP の状態が読める", async (_label, call) => {
    fetchMock.mockImplementation(async () => page(502))
    const error = await call(useClient()).then(
      () => null,
      (cause: unknown) => cause
    )
    expect(httpStatusOf(error)).toBe(502)
  })

  it("JSON の 5xx は、サーバーのエラーのまま読める", async () => {
    const body = { error: { json: { message: "boom", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } } } }
    fetchMock.mockImplementation(async () => Response.json([body], { status: 500 }))
    await expect(pull(useClient())).rejects.toMatchObject({ message: "boom", data: { code: "INTERNAL_SERVER_ERROR" } })
  })

  it.each([
    ["ログインのページを返す Wi-Fi（200）", async () => page(200)],
    ["ログインが要る Wi-Fi（511）", async () => page(511)],
    ["通信の失敗", async () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("%s は、サーバーに届いたとはみなさない", async (_label, respond) => {
    fetchMock.mockImplementation(respond)
    const error = await pull(useClient()).then(
      () => null,
      (cause: unknown) => cause
    )
    expect(error).not.toBeNull()
    expect(httpStatusOf(error)).toBeUndefined()
  })

  it.each([
    ["5xx のページなら、オフラインとみなさない", 503, true],
    ["200 のページなら、オフラインとみなす", 200, false],
  ])("同期で受けたのが %s", async (_label, status, isOnline) => {
    fetchMock.mockImplementation(async () => page(status))
    const client = useClient()
    const db = new ShoppingMemosDB(`error-page-${crypto.randomUUID()}`)
    const engine = new SyncEngine({
      db,
      transport: { push: (input) => client.sync.push.mutate(input), pull: (input) => client.sync.pull.query(input) },
      e2ee: null,
      lockName: "error-page",
      locks: null,
      setTimer: () => 0,
      clearTimer: () => {},
    })
    await engine.sync()
    expect(fetchMock).toHaveBeenCalled()
    expect(engine.getState()).toMatchObject({ isOnline, isSyncing: false })
    await engine.stop()
    await db.delete()
  })
})
