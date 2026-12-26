// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"

const getSession = vi.hoisted(() => vi.fn())
const pushService = vi.hoisted(() => vi.fn())
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: async () => ({ api: { getSession } }) }))
vi.mock("@/modules/sync/application/services/SyncPushService", () => ({ syncPushService: { push: pushService } }))

import { POST } from "../route"
import { policies, resetRateLimiters } from "@/infrastructure/rate-limit/policies"

const pushInput = {
  protocolVersion: 4,
  operations: [
    {
      opId: "11111111-1111-4111-8111-111111111111",
      entity: "item",
      entityId: "33333333-3333-4333-8333-333333333333",
      type: "delete",
      clientTime: "2026-03-01T00:00:00.000Z",
    },
  ],
}

function batchPushRequest(count: number) {
  const procedures = Array.from({ length: count }, () => "sync.push").join(",")
  const body = Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), { json: pushInput }]))
  return new Request(`http://localhost/api/trpc/${procedures}?batch=1`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": "198.51.100.7" },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  resetRateLimiters()
  getSession.mockResolvedValue({ user: { id: "user-1" }, session: { createdAt: new Date() } })
  pushService.mockResolvedValue({ serverTime: "t", results: [] })
})

describe("POST /api/trpc: バッチと回数の制限 (#239)", () => {
  it("1 つのバッチに sync.push を 2 つ入れると、回数は 2 増える", async () => {
    const check = vi.spyOn(policies.syncPush, "check")

    const res = await POST(batchPushRequest(2))

    expect(res.status).toBe(200)
    expect(check).toHaveBeenCalledTimes(2)
    expect(check).toHaveBeenNthCalledWith(1, "user-1")
    expect(check).toHaveBeenNthCalledWith(2, "user-1")
    expect(pushService).toHaveBeenCalledTimes(2)
  })

  it("上限の残りが 1 回のとき、バッチの 2 つ目は TOO_MANY_REQUESTS（HTTP 429）で断られる", async () => {
    for (let i = 0; i < 59; i++) await policies.syncPush.check("user-1")

    const res = await POST(batchPushRequest(2))
    const body = (await res.json()) as Array<{ result?: unknown; error?: { json: { data: { code: string; httpStatus: number } } } }>

    expect(body[0].result).toBeDefined()
    expect(body[1].error?.json.data).toMatchObject({ code: "TOO_MANY_REQUESTS", httpStatus: 429 })
    expect(pushService).toHaveBeenCalledTimes(1)
  })
})
