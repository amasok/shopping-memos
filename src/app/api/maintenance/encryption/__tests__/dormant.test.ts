// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** 保守用の API の、期限で消す action（#299 の段階 6）。知らせと削除そのものは dormant-purge.db.test.ts */
const mocks = vi.hoisted(() => ({
  runBackfill: vi.fn(),
  notify: vi.fn(),
  purge: vi.fn(),
  status: vi.fn(),
  mailer: vi.fn(),
}))
vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: {} }))
vi.mock("@/modules/e2ee/infrastructure/e2eeStatus", () => ({ readE2eeStatus: async () => ({ users: {} }) }))
vi.mock("@/infrastructure/crypto/backfill", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/infrastructure/crypto/backfill")>()),
  runBackfill: mocks.runBackfill,
}))
vi.mock("@/infrastructure/auth/dormantNoticeMail", () => ({ dormantNoticeMailer: mocks.mailer }))
vi.mock("@/modules/e2ee/application/dormantPurge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/modules/e2ee/application/dormantPurge")>()),
  notifyDormantUsers: mocks.notify,
  purgeDormantUsers: mocks.purge,
  readDormantStatus: mocks.status,
}))

import { POST } from "../route"

const TOKEN = "maintenance-token-for-tests-0123456789"
const RESULT = { enabled: true, processed: 2, failed: 0, more: false }
const CONFIG = { days: 180, startsAt: new Date("2027-01-01T00:00:00+09:00") }
const MAILER = { send: vi.fn(), countSent: vi.fn() }

const post = (body: unknown, token = TOKEN) =>
  POST(
    new Request("http://localhost/api/maintenance/encryption", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
  )

beforeEach(() => {
  vi.resetAllMocks()
  mocks.notify.mockResolvedValue(RESULT)
  mocks.purge.mockResolvedValue(RESULT)
  mocks.mailer.mockReturnValue(MAILER)
  vi.stubEnv("MAINTENANCE_TOKEN", TOKEN)
  vi.stubEnv("DORMANT_PERSONAL_DATA_DAYS", "180")
  vi.stubEnv("DORMANT_PURGE_START", "2027-01-01")
})
afterEach(() => vi.unstubAllEnvs())

describe("保守用の API の dormant-notify・dormant-purge", () => {
  it("環境変数の期限と人数を渡し、件数だけを返す", async () => {
    const notified = await post({ action: "dormant-notify", limit: 5 })
    expect(notified.status).toBe(200)
    expect(await notified.json()).toEqual({ action: "dormant-notify", ...RESULT })
    expect(mocks.notify).toHaveBeenCalledWith(expect.anything(), MAILER, { config: CONFIG, limit: 5 })

    const purged = await post({ action: "dormant-purge" })
    expect(await purged.json()).toEqual({ action: "dormant-purge", ...RESULT })
    expect(mocks.purge).toHaveBeenCalledWith(expect.anything(), { config: CONFIG, limit: undefined })
    expect(mocks.runBackfill).not.toHaveBeenCalled()
  })

  // Scenario: 期限の日数が決まっていなければ何もしない
  it.each(["DORMANT_PERSONAL_DATA_DAYS", "DORMANT_PURGE_START"])("%s がなければ、送信も用意せず、期限なしで呼ぶ", async (name) => {
    vi.stubEnv(name, "")
    const res = await post({ action: "dormant-notify" })
    expect(await res.json()).toEqual({ action: "dormant-notify", enabled: false, processed: 0, failed: 0, more: false })
    expect(mocks.mailer).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()
    await post({ action: "dormant-purge" })
    expect(mocks.purge).toHaveBeenCalledWith(expect.anything(), { config: null, limit: undefined })
  })

  it.each([0, 101, 1.5, "1"])("limit が %j なら 400 で、何もしない", async (limit) => {
    for (const action of ["dormant-notify", "dormant-purge"]) expect((await post({ action, limit })).status).toBe(400)
    expect(mocks.notify).not.toHaveBeenCalled()
    expect(mocks.purge).not.toHaveBeenCalled()
  })

  it("トークンが違えば 404 で、何もしない", async () => {
    expect((await post({ action: "dormant-purge" }, "wrong-token-wrong-token-wrong-token-00")).status).toBe(404)
    expect(mocks.purge).not.toHaveBeenCalled()
  })

  // Scenario: status に期限で消す対象の人数が出る
  it("status に、期限で消す対象の人数を足す", async () => {
    mocks.runBackfill.mockResolvedValue({ action: "status" })
    mocks.status.mockResolvedValue({ enabled: true, purgeable: 3 })
    const res = await post({ action: "status" })
    expect(await res.json()).toEqual({ action: "status", e2ee: { users: {} }, dormant: { enabled: true, purgeable: 3 } })
    expect(mocks.status).toHaveBeenCalledWith(expect.anything(), { config: CONFIG })
  })
})
