// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest"

const repo = vi.hoisted(() => ({
  findByUserId: vi.fn(), createEncrypted: vi.fn(), isOwner: vi.fn(), isMember: vi.fn(), update: vi.fn(),
  delete: vi.fn(), findMembers: vi.fn(), removeMember: vi.fn(),
}))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository", () => ({ groupRepository: repo }))

import { identityRouter } from "../identity"
import { E2eeError } from "@/modules/e2ee/application/services/keySetGuards"
import { GroupNameRejectedError, GroupOwnerRemovalError } from "@/modules/identity/domain/errors"

const G = "22222222-2222-4222-8222-222222222222"
const U = "11111111-1111-4111-8111-111111111111"
const me = "user-1"
const caller = () => identityRouter.createCaller({ userId: me } as never)

beforeEach(() => {
  vi.resetAllMocks()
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

  it("createGroup は自分をオーナーにして、暗号化したグループを作る", async () => {
    repo.createEncrypted.mockResolvedValue({ id: G })
    const b32 = Buffer.alloc(32, 2).toString("base64url")
    const keyId = "A".repeat(16)
    const name = `e1.g${keyId}.${Buffer.alloc(64, 1).toString("base64url")}`
    const self = {
      publicKey: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url"),
      selfWrapped: `w1.${Buffer.alloc(60, 1).toString("base64url")}`,
      memberProof: b32,
    }
    const encryption = { groupId: G, identityProof: b32, keyId, accessHash: b32, self }
    expect(await caller().createGroup({ name, encryption })).toEqual({ id: G })
    expect(repo.createEncrypted).toHaveBeenCalledWith({ id: G, name, ownerId: me }, expect.any(Function))
  })

  it("鍵の付いていない作成（前の版のアプリ）は、何も作らずに入力の誤りとして断る（#438）", async () => {
    await expect(caller().createGroup({ name: "家族" } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(repo.createEncrypted).not.toHaveBeenCalled()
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

