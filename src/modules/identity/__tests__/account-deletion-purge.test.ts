// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
  execute: vi.fn(),
  notifyUserById: vi.fn(async () => {}),
  notifyByEmail: vi.fn(async () => {}),
  notifyGroupKeyLoss: vi.fn(async () => {}),
}))
vi.mock("../infrastructure/accountDeletionExecution", () => ({ executeAccountDeletion: m.execute }))
vi.mock("@/infrastructure/auth/notifyUserById", () => ({
  notifyUserById: m.notifyUserById,
  notifyByEmail: m.notifyByEmail,
}))
vi.mock("@/infrastructure/auth/groupKeyLossMail", () => ({ notifyGroupKeyLoss: m.notifyGroupKeyLoss }))

import { executeDueAccountDeletions } from "../infrastructure/accountDeletionPurge"

/** 期限を過ぎた退会を、何人・いつまで実行するか（#360 の design D6）。だれが消えるかは account-deletion-purge.db.test.ts */
const NOW = new Date("2026-12-22T03:00:00.000Z")
const EMAIL = "departed@example.com"

function dbWith(count: number) {
  const rows = Array.from({ length: count }, (_, i) => ({ userId: `user-${i}` }))
  return { select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => rows }) }) }) }) } as never
}
const run = (count: number, clock?: () => number) =>
  executeDueAccountDeletions(dbWith(count), { now: NOW, environment: "test", clock })
const executed = () => m.execute.mock.calls.map(([, userId]) => userId)

describe("期限を過ぎた退会の実行", () => {
  let log: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    vi.clearAllMocks()
    m.execute.mockReset().mockResolvedValue({ status: "executed", email: EMAIL })
    log = vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => log.mockRestore())

  it("1 回に 5 人まで、読んだ順に実行する", async () => {
    await run(7)
    expect(executed()).toEqual(["user-0", "user-1", "user-2", "user-3", "user-4"])
    expect(m.execute).toHaveBeenCalledWith(expect.anything(), "user-0", { now: NOW, environment: "test" })
  })

  it("失敗した人と、何もしなかった人は 5 人に数えず、後ろの人まで進む", async () => {
    for (let i = 0; i < 5; i++) m.execute.mockRejectedValueOnce(new Error("broken"))
    m.execute.mockResolvedValueOnce({ status: "skipped" })
    await run(8)
    expect(executed()).toHaveLength(8)
    expect(m.notifyByEmail).toHaveBeenCalledTimes(2)
  })

  it("20 秒たったら、次の人を始めない", async () => {
    let time = 0
    m.execute.mockImplementation(async () => {
      time += 10_000
      return { status: "executed", email: null }
    })
    await run(5, () => time)
    expect(executed()).toHaveLength(2)
  })

  it("失敗のログに、利用者 ID・メールアドレス・DB のエラーの値を出さない", async () => {
    m.execute.mockRejectedValueOnce(
      Object.assign(new Error(`Failed query: delete params: user-0,${EMAIL}`), { params: ["user-0", EMAIL] })
    )
    await run(1)
    expect(log).toHaveBeenCalledTimes(1)
    const text = log.mock.calls.flat().map(String).join()
    expect(text).toContain("退会の実行に失敗しました")
    expect(text).not.toMatch(/user-0|example\.com/)
  })

  it("実行した人には、消す前のアドレスに完了を知らせる。アドレスを読めなかった人と、何もしなかった人には送らない", async () => {
    m.execute.mockResolvedValueOnce({ status: "executed", email: EMAIL })
    m.execute.mockResolvedValueOnce({ status: "executed", email: null })
    m.execute.mockResolvedValueOnce({ status: "skipped" })
    await run(3)
    expect(m.notifyByEmail).toHaveBeenCalledExactlyOnceWith(EMAIL, expect.any(String), { kind: "account-deletion-executed" })
    expect(m.notifyUserById).not.toHaveBeenCalled()
    expect(m.notifyGroupKeyLoss).not.toHaveBeenCalled()
  })

  it("延ばしたら、本人と残るメンバーに新しい日時を知らせる", async () => {
    const executeAfter = new Date("2026-12-29T03:00:00.000Z")
    const groups = [{ groupId: "g", memberIds: ["b"] }]
    m.execute.mockResolvedValue({ status: "postponed", executeAfter, groups })
    await run(1)
    expect(m.notifyUserById).toHaveBeenCalledExactlyOnceWith("user-0", expect.any(String), {
      kind: "account-deletion-postponed",
      executeAfter,
    })
    expect(m.notifyGroupKeyLoss).toHaveBeenCalledExactlyOnceWith("user-0", groups, executeAfter)
    expect(m.notifyByEmail).not.toHaveBeenCalled()
  })
})
