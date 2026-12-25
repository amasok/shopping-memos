// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest"

const repo = vi.hoisted(() => ({
  findByUserId: vi.fn(), createWithOwner: vi.fn(), isOwner: vi.fn(), isMember: vi.fn(), update: vi.fn(),
  delete: vi.fn(), findById: vi.fn(), regenerateInviteCode: vi.fn(), setInviteEnabled: vi.fn(),
  findMembers: vi.fn(), createEncrypted: vi.fn(),
  recordInviteCodeAttempt: vi.fn(), findByInviteCode: vi.fn(), addMemberToPlainGroup: vi.fn(), removeMember: vi.fn(),
}))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository", () => ({ groupRepository: repo }))

import { identityRouter } from "../identity"
import { E2eeError } from "@/modules/e2ee/application/services/keySetGuards"
import { GroupNameRejectedError, GroupOwnerRemovalError } from "@/modules/identity/domain/errors"
import { INVITE_CODE_MAX_ATTEMPTS } from "@/modules/identity/domain/entities/InviteCode"
import { clientIpKey } from "@/infrastructure/http/clientIp"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"

const G = "22222222-2222-4222-8222-222222222222"
const U = "11111111-1111-4111-8111-111111111111"
const me = "user-1"
const caller = () => identityRouter.createCaller({ userId: me } as never)
const day = 24 * 60 * 60 * 1000

beforeEach(() => {
  vi.resetAllMocks()
  resetRateLimiters()
})

describe("identity: 認証", () => {
  it("ログインしていないと UNAUTHORIZED", async () => {
    await expect(identityRouter.createCaller({} as never).getGroups()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
  })
})

describe("identity: グループ", () => {
  it("getGroups は自分のグループを返す", async () => {
    repo.findByUserId.mockResolvedValue([{ id: G }])
    expect(await caller().getGroups()).toEqual([{ id: G }])
    expect(repo.findByUserId).toHaveBeenCalledWith(me)
  })

  it("createGroup は自分をオーナーにして作る", async () => {
    repo.createWithOwner.mockResolvedValue({ id: G })
    await caller().createGroup({ name: "家族" })
    expect(repo.createWithOwner).toHaveBeenCalledWith(expect.objectContaining({ name: "家族", ownerId: me }))
  })

  it("updateGroup はオーナー以外 FORBIDDEN", async () => {
    repo.isOwner.mockResolvedValue(false)
    await expect(caller().updateGroup({ id: G, name: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(repo.update).not.toHaveBeenCalled()
  })

  it("updateGroup はオーナーなら更新する", async () => {
    repo.isOwner.mockResolvedValue(true)
    repo.update.mockResolvedValue({ id: G })
    await caller().updateGroup({ id: G, name: "新" })
    expect(repo.update).toHaveBeenCalledWith({ id: G, name: "新" })
  })

  it("deleteGroup はオーナー以外 FORBIDDEN", async () => {
    repo.isOwner.mockResolvedValue(false)
    await expect(caller().deleteGroup({ id: G })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(repo.delete).not.toHaveBeenCalled()
  })

  it("deleteGroup はオーナーなら削除する", async () => {
    repo.isOwner.mockResolvedValue(true)
    expect(await caller().deleteGroup({ id: G })).toEqual({ success: true })
    expect(repo.delete).toHaveBeenCalledWith(G, { confirmDataLoss: false })
  })
})

describe("identity: 招待コード", () => {
  it("regenerateInviteCode: オーナー以外は FORBIDDEN", async () => {
    repo.isOwner.mockResolvedValue(false)
    await expect(caller().regenerateInviteCode({ groupId: G })).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("regenerateInviteCode: 招待が停止中なら BAD_REQUEST", async () => {
    repo.isOwner.mockResolvedValue(true)
    repo.findById.mockResolvedValue({ id: G, inviteEnabled: false })
    await expect(caller().regenerateInviteCode({ groupId: G })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(repo.regenerateInviteCode).not.toHaveBeenCalled()
  })

  it("regenerateInviteCode: 有効なら再生成する", async () => {
    repo.isOwner.mockResolvedValue(true)
    repo.findById.mockResolvedValue({ id: G, inviteEnabled: true })
    repo.regenerateInviteCode.mockResolvedValue({ id: G })
    await caller().regenerateInviteCode({ groupId: G })
    expect(repo.regenerateInviteCode).toHaveBeenCalledWith(G)
  })

  it("setInviteEnabled: オーナー以外は FORBIDDEN", async () => {
    repo.isOwner.mockResolvedValue(false)
    await expect(caller().setInviteEnabled({ groupId: G, enabled: false })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(repo.setInviteEnabled).not.toHaveBeenCalled()
  })

  it("setInviteEnabled: オーナーなら切り替える", async () => {
    repo.isOwner.mockResolvedValue(true)
    repo.setInviteEnabled.mockResolvedValue({ id: G })
    await caller().setInviteEnabled({ groupId: G, enabled: false })
    expect(repo.setInviteEnabled).toHaveBeenCalledWith(G, false)
  })
})

describe("identity: メンバー", () => {
  it("getGroupMembers: メンバー以外は FORBIDDEN", async () => {
    repo.isMember.mockResolvedValue(false)
    await expect(caller().getGroupMembers({ groupId: G })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(repo.findMembers).not.toHaveBeenCalled()
  })

  it("getGroupMembers: メンバーなら一覧を返す", async () => {
    repo.isMember.mockResolvedValue(true)
    repo.findMembers.mockResolvedValue([{ userId: me }])
    expect(await caller().getGroupMembers({ groupId: G })).toEqual([{ userId: me }])
  })

  it("removeMember: オーナーでも本人でもなければ FORBIDDEN", async () => {
    repo.isOwner.mockResolvedValue(false)
    await expect(caller().removeMember({ groupId: G, userId: U })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(repo.removeMember).not.toHaveBeenCalled()
  })

  it("removeMember: オーナーは削除できない（BAD_REQUEST）", async () => {
    repo.isOwner.mockResolvedValue(true)
    await expect(caller().removeMember({ groupId: G, userId: U })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(repo.removeMember).not.toHaveBeenCalled()
  })

  it("removeMember: オーナーはほかのメンバーを削除できる", async () => {
    repo.isOwner.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await caller().removeMember({ groupId: G, userId: U })).toEqual({ success: true })
    expect(repo.removeMember).toHaveBeenCalledWith(G, U, me)
  })

  it("removeMember: メンバー本人は脱退できる", async () => {
    repo.isOwner.mockResolvedValue(false)
    const self = identityRouter.createCaller({ userId: U } as never)
    expect(await self.removeMember({ groupId: G, userId: U })).toEqual({ success: true })
    expect(repo.removeMember).toHaveBeenCalledWith(G, U, U)
  })
})

describe("identity: 暗号化したグループ (#300)", () => {
  it("切り替え済みのグループに平文の名前を送ると、理由の符号で断る", async () => {
    repo.isOwner.mockResolvedValue(true)
    repo.update.mockRejectedValue(new GroupNameRejectedError("E2EE_PLAINTEXT_REJECTED"))
    await expect(caller().updateGroup({ id: G, name: "家族" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "E2EE_PLAINTEXT_REJECTED",
    })
  })

  it("鍵を持つ最後の人は外せないと、符号で返す", async () => {
    repo.isOwner.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    repo.removeMember.mockRejectedValue(new E2eeError("E2EE_GROUP_LAST_KEY_HOLDER"))
    await expect(caller().removeMember({ groupId: G, userId: U })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "E2EE_GROUP_LAST_KEY_HOLDER",
    })
  })

  it("確かめた後に引き継いでオーナーになった人は、オーナーと同じ文で断る（#360）", async () => {
    repo.isOwner.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    repo.removeMember.mockRejectedValue(new GroupOwnerRemovalError())
    await expect(caller().removeMember({ groupId: G, userId: U })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "オーナーは削除できません。グループを削除してください。",
    })
  })

  it("deleteGroup は、読めなくなるものがあると確かめたかを渡す", async () => {
    repo.isOwner.mockResolvedValue(true)
    await caller().deleteGroup({ id: G, confirmDataLoss: true })
    expect(repo.delete).toHaveBeenCalledWith(G, { confirmDataLoss: true })
  })
})

describe("identity.joinByInviteCode", () => {
  const group = { id: G, inviteEnabled: true, inviteCodeExpiresAt: new Date(Date.now() + day) }

  it("試行回数が上限ちょうどならまだ試せる", async () => {
    repo.recordInviteCodeAttempt.mockResolvedValue(INVITE_CODE_MAX_ATTEMPTS)
    repo.findByInviteCode.mockResolvedValue(null)
    await expect(caller().joinByInviteCode({ inviteCode: "ABCDEFGH" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(repo.findByInviteCode).toHaveBeenCalled()
  })

  it("試行回数が上限を超えたら TOO_MANY_REQUESTS でコードを調べない", async () => {
    repo.recordInviteCodeAttempt.mockResolvedValue(INVITE_CODE_MAX_ATTEMPTS + 1)
    await expect(caller().joinByInviteCode({ inviteCode: "ABCDEFGH" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
    expect(repo.findByInviteCode).not.toHaveBeenCalled()
  })

  it.each([
    ["見つからない", null],
    ["招待が停止中", { ...group, inviteEnabled: false }],
    ["期限切れ", { ...group, inviteCodeExpiresAt: new Date(Date.now() - 1000) }],
  ])("%s ときは同じエラーメッセージを返す", async (_n, g) => {
    repo.recordInviteCodeAttempt.mockResolvedValue(1)
    repo.findByInviteCode.mockResolvedValue(g)
    const err = await caller().joinByInviteCode({ inviteCode: "ABCDEFGH" }).catch((e) => e)
    expect(err.code).toBe("BAD_REQUEST")
    expect(err.message).toContain("招待コードが無効")
  })

  it("すでにメンバーなら BAD_REQUEST", async () => {
    repo.recordInviteCodeAttempt.mockResolvedValue(1)
    repo.findByInviteCode.mockResolvedValue(group)
    repo.isMember.mockResolvedValue(true)
    await expect(caller().joinByInviteCode({ inviteCode: "ABCDEFGH" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(repo.addMemberToPlainGroup).not.toHaveBeenCalled()
  })

  it("切り替えの始まったグループには参加できず、使えないコードと同じ文で断る（#300）", async () => {
    repo.recordInviteCodeAttempt.mockResolvedValue(1)
    repo.findByInviteCode.mockResolvedValue(group)
    repo.isMember.mockResolvedValue(false)
    repo.addMemberToPlainGroup.mockResolvedValue(false)
    await expect(caller().joinByInviteCode({ inviteCode: "ABCDEFGH" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("招待コードが無効"),
    })
  })

  it("参加できたら member として追加してグループを返す", async () => {
    repo.recordInviteCodeAttempt.mockResolvedValue(1)
    repo.findByInviteCode.mockResolvedValue(group)
    repo.isMember.mockResolvedValue(false)
    repo.addMemberToPlainGroup.mockResolvedValue(true)
    expect(await caller().joinByInviteCode({ inviteCode: "ABCDEFGH" })).toEqual(group)
    expect(repo.addMemberToPlainGroup).toHaveBeenCalledWith(expect.objectContaining({ groupId: G, userId: me, role: "member" }))
  })
})

describe("identity.joinByInviteCode: 送信元 IP の回数の制限 (#239)", () => {
  // createContext と同じく、ヘッダから取ったキーを context に入れる
  const join = (userId: string, ip: string) =>
    identityRouter
      .createCaller({ userId, clientIp: clientIpKey(new Headers({ "x-real-ip": ip })) } as never)
      .joinByInviteCode({ inviteCode: "ABCDEFGH" })

  it("同じ IP から別々のユーザーで 1 時間に 30 回を超えると、コードを調べずユーザーの試行も記録せずに断る", async () => {
    repo.recordInviteCodeAttempt.mockResolvedValue(1)
    repo.findByInviteCode.mockResolvedValue(null)
    for (let i = 0; i < 30; i++) {
      await expect(join(`user-${i}`, "198.51.100.7")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    }
    expect(repo.recordInviteCodeAttempt).toHaveBeenCalledTimes(30)

    const error = await join("user-30", "198.51.100.7").catch((e: unknown) => e)

    expect(error).toMatchObject({ code: "TOO_MANY_REQUESTS", message: "リクエストが多すぎます。しばらくしてからお試しください" })
    expect(repo.recordInviteCodeAttempt).toHaveBeenCalledTimes(30)
    expect(repo.findByInviteCode).toHaveBeenCalledTimes(30)
    // 別の IP は断られない
    await expect(join("user-31", "198.51.100.8")).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("同じ /64 の IPv6 アドレスは同じ回数として数える", async () => {
    repo.recordInviteCodeAttempt.mockResolvedValue(1)
    repo.findByInviteCode.mockResolvedValue(null)
    for (let i = 0; i < 30; i++) await join(`user-${i}`, i % 2 ? "2001:db8:1:2::1" : "2001:db8:1:2:ffff::9").catch(() => {})

    await expect(join("user-x", "2001:db8:1:2::5")).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
    await expect(join("user-y", "2001:db8:1:3::1")).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("ユーザー単位の制限は今どおり残り、1 人で 11 回目は試行回数の上限で断る", async () => {
    let attempts = 0
    repo.recordInviteCodeAttempt.mockImplementation(async () => ++attempts)
    repo.findByInviteCode.mockResolvedValue(null)
    for (let i = 0; i < INVITE_CODE_MAX_ATTEMPTS; i++) {
      await expect(join(me, "198.51.100.9")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    }

    const error = await join(me, "198.51.100.9").catch((e: unknown) => e)

    expect(error).toMatchObject({ code: "TOO_MANY_REQUESTS", message: "試行回数が上限に達しました。しばらくしてからお試しください" })
  })
})
