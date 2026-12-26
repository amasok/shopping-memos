// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest"

const pushService = vi.hoisted(() => vi.fn())
const pullService = vi.hoisted(() => vi.fn())
const merge = vi.hoisted(() => vi.fn())
const recordUserSeen = vi.hoisted(() => vi.fn())
const purgeAuthRecordsInBackground = vi.hoisted(() => vi.fn())

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/modules/identity/infrastructure/repositories/userActivity", async (orig) => ({
  ...(await orig<typeof import("@/modules/identity/infrastructure/repositories/userActivity")>()),
  recordUserSeen,
}))
vi.mock("@/modules/identity/infrastructure/authRecordPurge", () => ({ purgeAuthRecordsInBackground }))
vi.mock("@/modules/sync/application/services/DataMergeService", () => ({ dataMergeService: { merge } }))
vi.mock("@/modules/sync/application/services/SyncPushService", () => ({ syncPushService: { push: pushService } }))
vi.mock("@/modules/sync/application/services/SyncPullService", () => ({ syncPullService: { pull: pullService } }))

import { syncRouter } from "../sync"
import { InvalidCursorError } from "@/modules/sync/application/errors"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { SYNC_PROTOCOL_VERSION } from "@/shared/schemas/sync"

const OP = "11111111-1111-4111-8111-111111111111"
const ENT = "33333333-3333-4333-8333-333333333333"
const caller = () => syncRouter.createCaller({ userId: "user-1" } as never)

beforeEach(() => {
  vi.resetAllMocks()
  resetRateLimiters()
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("sync.push", () => {
  const push = (protocolVersion: number) =>
    caller().push({
      protocolVersion,
      operations: [{ opId: OP, entity: "item", entityId: ENT, type: "update", patch: { name: "x" }, clientTime: "2026-03-01T00:00:00.000Z" }],
    })

  it("版 3 なら、ユーザーと操作をそのまま SyncPushService に渡す（#62 O4・#299）", async () => {
    pushService.mockResolvedValue({ serverTime: "t", results: [] })
    expect(await push(3)).toEqual({ serverTime: "t", results: [] })
    expect(pushService).toHaveBeenCalledWith("user-1", [expect.objectContaining({ opId: OP, entityId: ENT })], 3)
  })

  it.each([1, 2])("版 %i の同期は CLIENT_TOO_OLD で断る（sync.push は何も適用しない。#298・#299）", async (version) => {
    await expect(push(version)).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "CLIENT_TOO_OLD" })
    expect(pushService).not.toHaveBeenCalled()
  })

  it("対応外の protocolVersion は CLIENT_TOO_OLD（PRECONDITION_FAILED）で、何も適用しない", async () => {
    await expect(push(0)).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "CLIENT_TOO_OLD" })
    await expect(push(5)).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "CLIENT_TOO_OLD" })
    expect(pushService).not.toHaveBeenCalled()
  })

  it("端末が名乗る版 4 を受け付ける（#300）", async () => {
    pushService.mockResolvedValue({ serverTime: "t", results: [] })
    await push(4)
    expect(pushService).toHaveBeenCalledWith(expect.any(String), expect.any(Array), 4)
    expect(SYNC_PROTOCOL_VERSION).toBe(4)
  })

  it("暗号化したグループに入った利用者の版 3（ClientTooOldError）は CLIENT_TOO_OLD にする（#300）", async () => {
    const { ClientTooOldError } = await import("@/modules/sync/application/e2eeRules")
    const tooOld = { code: "PRECONDITION_FAILED", message: "CLIENT_TOO_OLD" }
    pushService.mockRejectedValue(new ClientTooOldError())
    pullService.mockRejectedValue(new ClientTooOldError())
    merge.mockRejectedValue(new ClientTooOldError())
    await expect(push(3)).rejects.toMatchObject(tooOld)
    await expect(caller().pull({ protocolVersion: 3 })).rejects.toMatchObject(tooOld)
    const data = { items: [], tags: [], lists: [], listItems: [], history: [] }
    await expect(caller().merge({ protocolVersion: 3, data })).rejects.toMatchObject(tooOld)
    expect(merge).toHaveBeenCalledWith("user-1", data, undefined, 3)
  })

  it("退会の実行と重なった push・merge（DepartedUserError）は UNAUTHORIZED にする（#360）", async () => {
    const { DepartedUserError } = await import("@/infrastructure/db/errors")
    pushService.mockRejectedValue(new DepartedUserError())
    merge.mockRejectedValue(new DepartedUserError())
    await expect(push(3)).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    const data = { items: [], tags: [], lists: [], listItems: [], history: [] }
    await expect(caller().merge({ protocolVersion: 3, data })).rejects.toMatchObject({ code: "UNAUTHORIZED" })
  })

  it("画面の利用者とログイン中の利用者が違えば UNAUTHORIZED で、push・pull・merge のどれも動かさない（#299）", async () => {
    const data = { items: [], tags: [], lists: [], listItems: [], history: [] }
    const refused = { code: "UNAUTHORIZED", message: "SESSION_USER_CHANGED" }
    const expectedUserId = "user-2"
    await expect(caller().push({ protocolVersion: 3, operations: [], expectedUserId })).rejects.toMatchObject(refused)
    await expect(caller().pull({ protocolVersion: 3, expectedUserId })).rejects.toMatchObject(refused)
    await expect(caller().merge({ protocolVersion: 3, data, expectedUserId })).rejects.toMatchObject(refused)
    for (const service of [pushService, pullService, merge, recordUserSeen]) expect(service).not.toHaveBeenCalled()

    pushService.mockResolvedValue({ serverTime: "t", results: [] })
    await caller().push({ protocolVersion: 3, operations: [], expectedUserId: "user-1" })
    expect(pushService).toHaveBeenCalledTimes(1)
  })

  it("101 件以上の操作は入力の検証で拒否する", async () => {
    const operations = Array.from({ length: 101 }, () => ({
      opId: OP, entity: "item" as const, entityId: ENT, type: "delete" as const, clientTime: "2026-03-01T00:00:00.000Z",
    }))
    await expect(caller().push({ protocolVersion: 4, operations })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(pushService).not.toHaveBeenCalled()
  })
})

describe("sync.pull（#62 O5）", () => {
  it("ユーザーとカーソルを SyncPullService に渡し、結果をそのまま返す", async () => {
    const out = { serverTime: "t", changes: { tags: [], items: [], lists: [], listItems: [] }, memberships: { groupIds: [] }, nextCursor: "c", hasMore: false }
    pullService.mockResolvedValue(out)
    expect(await caller().pull({ protocolVersion: 3, cursor: "abc" })).toEqual(out)
    expect(pullService).toHaveBeenCalledWith("user-1", "abc", 3)
  })

  it("最後に使った日時を、1 日に 1 回までの指定で記録する（#299）", async () => {
    pullService.mockResolvedValue({})
    await caller().pull({ protocolVersion: 4 })
    expect(recordUserSeen).toHaveBeenCalledWith(expect.anything(), "user-1", expect.any(Date), {
      minIntervalMs: 24 * 60 * 60 * 1000,
    })
  })

  it("期限を過ぎた認証の記録の掃除を、応答と切り離して流す（#306）", async () => {
    pullService.mockResolvedValue({})
    await caller().pull({ protocolVersion: 4 })
    expect(purgeAuthRecordsInBackground).toHaveBeenCalledTimes(1)
    expect(purgeAuthRecordsInBackground).toHaveBeenCalledWith(expect.anything(), expect.any(Date))
  })

  // Scenario: 断られる古い版の同期でも最後に使った日時が進む（#299 の段階 6）
  it.each([1, 2])("版 %i の同期は CLIENT_TOO_OLD で断るが、最後に使った日時は 1 日に 1 回まで記録する", async (protocolVersion) => {
    const tooOld = { code: "PRECONDITION_FAILED", message: "CLIENT_TOO_OLD" }
    const seen = [expect.anything(), "user-1", expect.any(Date), { minIntervalMs: 24 * 60 * 60 * 1000 }]
    await expect(caller().pull({ protocolVersion })).rejects.toMatchObject(tooOld)
    expect(recordUserSeen.mock.calls).toEqual([seen])
    // 送る変更のある端末は、push で断られて pull まで進まない
    await expect(caller().push({ protocolVersion, operations: [] })).rejects.toMatchObject(tooOld)
    expect(recordUserSeen.mock.calls).toEqual([seen, seen])
    expect(pullService).not.toHaveBeenCalled()
    expect(pushService).not.toHaveBeenCalled()
  })

  it("対応外の protocolVersion は CLIENT_TOO_OLD で、何も読まない", async () => {
    await expect(caller().pull({ protocolVersion: 5 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "CLIENT_TOO_OLD" })
    expect(pullService).not.toHaveBeenCalled()
  })

  it("カーソルが不正なら BAD_REQUEST", async () => {
    pullService.mockRejectedValue(new InvalidCursorError())
    await expect(caller().pull({ protocolVersion: 4, cursor: "x" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("ほかのエラーはそのまま投げる", async () => {
    pullService.mockRejectedValue(new Error("db"))
    await expect(caller().pull({ protocolVersion: 4 })).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" })
  })
})

describe("sync.merge", () => {
  const empty = { items: [], tags: [], lists: [], listItems: [], history: [] }
  const okResult = {
    success: true, errors: [], failedCount: 0, failedRecords: [], idMappings: { tags: {} },
    mergedCounts: { items: 0 }, alreadyMergedCount: 0, fatal: false,
  }

  // 版を付けないのは #299 の段階 2 までの端末。受け付ける一番古い版（3）と取り違えない
  it.each([
    ["版 1", { protocolVersion: 1 }],
    ["版 2", { protocolVersion: 2 }],
    ["版のない", {}],
  ])("%s の取り込みは CLIENT_TOO_OLD で断り、何も取り込まない（#299）", async (_, version) => {
    await expect(caller().merge({ ...version, data: empty })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "CLIENT_TOO_OLD",
    })
    expect(merge).not.toHaveBeenCalled()
  })

  it("全体が失敗したら INTERNAL_SERVER_ERROR にして、完了扱いにしない", async () => {
    merge.mockResolvedValue({ ...okResult, success: false, fatal: true, errors: ["tx"] })
    await expect(caller().merge({ protocolVersion: 4, data: empty })).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" })
  })

  it.each([3, 4])("版 %i に、結果とマッピングだけを返す（サーバーの行は返さない。#300・#388）", async (protocolVersion) => {
    merge.mockResolvedValue(okResult)
    const res = await caller().merge({ protocolVersion, data: empty })
    expect(res).toEqual({
      idMappings: { tags: {} },
      mergeResult: {
        success: true, mergedCounts: { items: 0 }, notImportedCount: 0, notImported: [], alreadyMergedCount: 0, errors: [],
      },
    })
  })

  it("形式が不正な要素は取り込めなかった件数に数え、成功扱いにしない", async () => {
    merge.mockResolvedValue(okResult)
    const res = await caller().merge({ protocolVersion: 4, data: { ...empty, items: [{ bogus: true }] } })
    expect(res.mergeResult.success).toBe(false)
    expect(res.mergeResult.notImportedCount).toBe(1)
    expect(res.mergeResult.notImported).toEqual([{ entity: "items", requestIndex: 0 }])
  })

  it("サービスで失敗したレコードは、リクエスト内の位置に直して返す", async () => {
    merge.mockResolvedValue({ ...okResult, success: false, failedCount: 1, errors: ["e"], failedRecords: [{ entity: "tags", index: 0 }] })
    // 1 件目は形式不正でスキップされ、2 件目（有効）がサービスに渡って失敗する → リクエスト内の位置は 1
    const valid = { id: "44444444-4444-4444-8444-444444444444", name: "食品", createdAt: "2026-03-01T00:00:00Z" }
    const res = await caller().merge({ protocolVersion: 4, data: { ...empty, tags: [{ bogus: true }, valid] } })
    expect(res.mergeResult.notImportedCount).toBe(2)
    expect(res.mergeResult.notImported).toEqual([
      { entity: "tags", requestIndex: 0 },
      { entity: "tags", requestIndex: 1 },
    ])
  })
})

describe("sync: 回数の制限 (#239)", () => {
  const empty = { items: [], tags: [], lists: [], listItems: [], history: [] }
  const pushInput = {
    protocolVersion: 4,
    operations: [{ opId: OP, entity: "item" as const, entityId: ENT, type: "delete" as const, clientTime: "2026-03-01T00:00:00.000Z" }],
  }
  const as = (userId: string) => syncRouter.createCaller({ userId } as never)

  it("merge はユーザーごとに 1 時間 20 回を超えると、DB に書かずに断る", async () => {
    merge.mockResolvedValue({ success: false, fatal: true, errors: ["tx"] })
    for (let i = 0; i < 20; i++) {
      await expect(as("user-1").merge({ protocolVersion: 4, data: empty })).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" })
    }
    expect(merge).toHaveBeenCalledTimes(20)

    const error = await as("user-1").merge({ protocolVersion: 4, data: empty }).catch((e: unknown) => e)

    expect(error).toMatchObject({ code: "TOO_MANY_REQUESTS", message: "リクエストが多すぎます。しばらくしてからお試しください" })
    expect(merge).toHaveBeenCalledTimes(20)
    // ほかのユーザーは断られない
    await expect(as("user-2").merge({ protocolVersion: 4, data: empty })).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" })
    expect(merge).toHaveBeenCalledTimes(21)
  })

  it("push はユーザーごとに 1 分 60 回を超えると、操作を適用せずに断る", async () => {
    pushService.mockResolvedValue({ serverTime: "t", results: [] })
    for (let i = 0; i < 60; i++) await as("user-1").push(pushInput)
    expect(pushService).toHaveBeenCalledTimes(60)

    await expect(as("user-1").push(pushInput)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
    expect(pushService).toHaveBeenCalledTimes(60)
    expect(await as("user-2").push(pushInput)).toEqual({ serverTime: "t", results: [] })
  })

  it("ログインしていない push は UNAUTHORIZED で、回数に数えない", async () => {
    pushService.mockResolvedValue({ serverTime: "t", results: [] })
    for (let i = 0; i < 70; i++) {
      await expect(syncRouter.createCaller({} as never).push(pushInput)).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    }
    expect(await as("user-1").push(pushInput)).toEqual({ serverTime: "t", results: [] })
  })
})
