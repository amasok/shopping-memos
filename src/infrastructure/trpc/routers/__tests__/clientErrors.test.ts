// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"

const repo = vi.hoisted(() => ({
  isOwner: vi.fn(), update: vi.fn(), delete: vi.fn(), removeMember: vi.fn(), createEncrypted: vi.fn(),
}))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/notifyUserById", () => ({ notifyUserById: vi.fn() }))
vi.mock("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository", () => ({ groupRepository: repo }))
vi.mock("@/modules/identity/infrastructure/authRecordPurge", () => ({ purgeAuthRecordsInBackground: vi.fn() }))
vi.mock("@/modules/identity/infrastructure/repositories/userActivity", () => ({ SEEN_INTERVAL_MS: 1, recordUserSeen: vi.fn() }))

import { appRouter } from "../index"
import { INTERNAL_ERROR_MESSAGE, formatErrorShape } from "../../error-format"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { DepartedUserError, DuplicateIdError, RowNotFoundError } from "@/infrastructure/db/errors"
import { E2eeError } from "@/modules/e2ee/application/services/keySetGuards"
import { GroupInviteService } from "@/modules/e2ee/application/services/GroupInviteService"
import { GroupKeyService } from "@/modules/e2ee/application/services/GroupKeyService"
import { KeySetService } from "@/modules/e2ee/application/services/KeySetService"
import {
  AccountDeletionRequestError,
  EmailChangeError,
  GroupNameRejectedError,
  GroupOwnerRemovalError,
} from "@/modules/identity/domain/errors"
import { DrizzleAccountDeletionRepository } from "@/modules/identity/infrastructure/repositories/DrizzleAccountDeletionRepository"
import { DrizzleEmailChangeRepository } from "@/modules/identity/infrastructure/repositories/DrizzleEmailChangeRepository"
import { InvalidCursorError, MergeTimedOutError } from "@/modules/sync/application/errors"
import { ClientTooOldError } from "@/modules/sync/application/e2eeRules"
import { dataMergeService } from "@/modules/sync/application/services/DataMergeService"
import { syncPullService } from "@/modules/sync/application/services/SyncPullService"
import { syncPushService } from "@/modules/sync/application/services/SyncPushService"
import { ACCOUNT_DELETION_ERRORS } from "@/shared/schemas/accountDeletion"
import { E2EE_ERRORS, E2EE_WRITE_REJECTIONS, type E2eeErrorCode } from "@/shared/schemas/e2ee"

/**
 * domain のエラーと、端末に返る code・message の対応（#388）。端末は message の符号で動きを変えるので、
 * 実装の表（error-format.ts）を写さず、ここに書き出したものと比べる
 */
const E2EE_CODES: Record<keyof typeof E2EE_ERRORS, string> = {
  keysExist: "CONFLICT",
  noKeys: "PRECONDITION_FAILED",
  keyOutdated: "CONFLICT",
  authKeyInvalid: "FORBIDDEN",
  wrapExists: "CONFLICT",
  wrapNotFound: "NOT_FOUND",
  passkeyNotFound: "NOT_FOUND",
  startEncryptionOff: "PRECONDITION_FAILED",
  notStarted: "PRECONDITION_FAILED",
  migrationIncomplete: "CONFLICT",
  resetNotRequested: "PRECONDITION_FAILED",
  resetTooEarly: "PRECONDITION_FAILED",
  resetExpired: "PRECONDITION_FAILED",
  resetCooldown: "PRECONDITION_FAILED",
  publicKeyInvalid: "BAD_REQUEST",
  identityMissing: "PRECONDITION_FAILED",
  identityChanged: "CONFLICT",
  identityProofInvalid: "FORBIDDEN",
  groupNotMember: "FORBIDDEN",
  groupEncryptionOff: "PRECONDITION_FAILED",
  groupNotReady: "PRECONDITION_FAILED",
  groupAlreadyStarted: "CONFLICT",
  groupNotStarted: "PRECONDITION_FAILED",
  groupMembersChanged: "CONFLICT",
  groupKeyOutdated: "CONFLICT",
  groupAccessInvalid: "FORBIDDEN",
  groupKeyWaiting: "PRECONDITION_FAILED",
  groupKeyExists: "CONFLICT",
  groupNotOwner: "FORBIDDEN",
  groupAlreadyMember: "CONFLICT",
  groupInviteLimit: "PRECONDITION_FAILED",
  groupInviteInvalid: "BAD_REQUEST",
  groupRequestNotFound: "NOT_FOUND",
  groupQrInvalid: "BAD_REQUEST",
  groupLastKeyHolder: "PRECONDITION_FAILED",
  groupDeleteLosesData: "PRECONDITION_FAILED",
  groupNotMigrated: "PRECONDITION_FAILED",
  groupAgentsOff: "PRECONDITION_FAILED",
  agentsServerOff: "PRECONDITION_FAILED",
}

const G = "22222222-2222-4222-8222-222222222222"
const me = "user-1"
const caller = appRouter.createCaller({ userId: me, sessionId: "session-1", sessionCreatedAt: new Date() })

beforeEach(() => {
  vi.restoreAllMocks()
  resetRateLimiters()
  repo.isOwner.mockResolvedValue(true)
  vi.spyOn(console, "error").mockImplementation(() => {})
})

/** 各ルーターの手続きと、その中の処理に error を投げさせる方法 */
const calls = {
  "e2ee.startEncryption": (error: Error) => {
    vi.spyOn(KeySetService.prototype, "startEncryption").mockRejectedValue(error)
    return caller.e2ee.startEncryption()
  },
  "groupKeys.getState": (error: Error) => {
    vi.spyOn(GroupKeyService.prototype, "getState").mockRejectedValue(error)
    return caller.groupKeys.getState({ groupId: G })
  },
  "groupInvites.list": (error: Error) => {
    vi.spyOn(GroupInviteService.prototype, "list").mockRejectedValue(error)
    return caller.groupInvites.list({ groupId: G })
  },
  "identity.deleteGroup": (error: Error) => {
    repo.delete.mockRejectedValue(error)
    return caller.identity.deleteGroup({ id: G })
  },
  "identity.updateGroup": (error: Error) => {
    repo.update.mockRejectedValue(error)
    return caller.identity.updateGroup({ id: G, name: "x" })
  },
  "identity.removeMember": (error: Error) => {
    repo.isOwner.mockImplementation(async (_groupId: string, userId: string) => userId === me)
    repo.removeMember.mockRejectedValue(error)
    return caller.identity.removeMember({ groupId: G, userId: "11111111-1111-4111-8111-111111111111" })
  },
  "accountDeletion.request": (error: Error) => {
    vi.spyOn(DrizzleAccountDeletionRepository.prototype, "request").mockRejectedValue(error)
    return caller.accountDeletion.request({ choices: [], confirmedKeyLossGroupIds: [], expectedUserId: me })
  },
  "emailChange.confirm": (error: Error) => {
    vi.spyOn(DrizzleEmailChangeRepository.prototype, "confirm").mockRejectedValue(error)
    return caller.emailChange.confirm({ expectedUserId: me, newEmail: "new@example.com", code: "123456" })
  },
  "sync.push": (error: Error) => {
    vi.spyOn(syncPushService, "push").mockRejectedValue(error)
    return caller.sync.push({ protocolVersion: 3, operations: [] })
  },
  "sync.pull": (error: Error) => {
    vi.spyOn(syncPullService, "pull").mockRejectedValue(error)
    return caller.sync.pull({ protocolVersion: 3 })
  },
  "sync.merge": (error: Error) => {
    vi.spyOn(dataMergeService, "merge").mockRejectedValue(error)
    return caller.sync.merge({ protocolVersion: 3, data: { items: [], tags: [], lists: [], listItems: [], history: [] } })
  },
}
type Call = keyof typeof calls

describe("domain のエラーと、端末に返る code・message（#388）", () => {
  it.each(Object.entries(E2EE_CODES))("E2eeError %s は %s で、符号だけを message にする", async (key, code) => {
    const message: E2eeErrorCode = E2EE_ERRORS[key as keyof typeof E2EE_ERRORS]
    for (const path of ["e2ee.startEncryption", "groupKeys.getState", "groupInvites.list", "identity.deleteGroup", "identity.removeMember"] as const) {
      await expect(calls[path](new E2eeError(message)), path).rejects.toMatchObject({ code, message })
    }
  })

  it.each(Object.values(ACCOUNT_DELETION_ERRORS))("退会の内容の誤り %s", async (message) => {
    const work = calls["accountDeletion.request"](new AccountDeletionRequestError(message))
    await expect(work).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message })
  })

  it.each([
    ["EMAIL_CHANGE_SAME", "BAD_REQUEST"],
    ["EMAIL_CHANGE_RESEND_TOO_SOON", "TOO_MANY_REQUESTS"],
    ["EMAIL_CHANGE_EXPIRED", "PRECONDITION_FAILED"],
    ["EMAIL_CHANGE_INVALID_CODE", "BAD_REQUEST"],
    ["EMAIL_CHANGE_IN_USE", "CONFLICT"],
  ] as const)("アドレスを変えられない %s は %s（#462）", async (message, code) => {
    const work = calls["emailChange.confirm"](new EmailChangeError(message))
    await expect(work).rejects.toMatchObject({ code, message })
  })

  it.each(Object.values(E2EE_WRITE_REJECTIONS))("グループの状態に合わない名前 %s", async (message) => {
    const work = calls["identity.updateGroup"](new GroupNameRejectedError(message))
    await expect(work).rejects.toMatchObject({ code: "CONFLICT", message })
  })

  const rows: [string, Call[], () => Error, { code: string; message: string }][] = [
    ["オーナーを外そうとした", ["identity.removeMember"], () => new GroupOwnerRemovalError(),
      { code: "BAD_REQUEST", message: "オーナーは削除できません。グループを削除してください。" }],
    ["端末の版が古い", ["sync.push", "sync.pull", "sync.merge"], () => new ClientTooOldError(),
      { code: "PRECONDITION_FAILED", message: "CLIENT_TOO_OLD" }],
    ["利用者がもういない", ["sync.push", "sync.pull", "sync.merge"], () => new DepartedUserError(),
      { code: "UNAUTHORIZED", message: "ログインが必要です" }],
    ["カーソルの不正", ["sync.pull"], () => new InvalidCursorError(), { code: "BAD_REQUEST", message: "カーソルが不正です" }],
    ["取り込みの時間切れ", ["sync.merge"], () => new MergeTimedOutError(), { code: "SERVICE_UNAVAILABLE", message: "MERGE_TIMED_OUT" }],
    ["対象の行がない",["identity.updateGroup", "sync.push"], () => new RowNotFoundError("タグ"),
      { code: "NOT_FOUND", message: "タグが見つかりません" }],
    ["ID の重複", ["identity.updateGroup", "sync.push"], () => new DuplicateIdError("タグ"),
      { code: "CONFLICT", message: "このタグの ID はすでに使われています" }],
  ]
  it.each(rows)("%s（%j）", async (_name, paths, error, expected) => {
    for (const path of paths) await expect(calls[path](error()), path).rejects.toMatchObject(expected)
  })

  it.each(Object.keys(calls) as Call[])("%s の知らないエラーは INTERNAL_SERVER_ERROR のままで、本番では中身を返さない（#135）", async (path) => {
    // 名前や code が似ていても、型が違えば知らないエラー
    const unknown = Object.assign(new Error("Failed query: params: user-1"), { name: "E2eeError", code: E2EE_ERRORS.noKeys })
    const error = await calls[path](unknown).then(() => null, (cause) => cause)
    expect(error).toMatchObject({ code: "INTERNAL_SERVER_ERROR" })
    const shape = formatErrorShape({ message: error.message, data: { stack: error.stack } }, error, { isProduction: true })
    expect(shape).toEqual({ message: INTERNAL_ERROR_MESSAGE, data: {} })
  })
})
