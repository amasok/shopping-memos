// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest"
import { deriveGroupAccessValue, generateGroupKey, hashSecretValue } from "@/modules/e2ee/domain/crypto"
import type { GroupAgents } from "../../../domain/groupAgents"
import type { GroupInviteRepository, LockedInviteGroup } from "../../../domain/repositories/GroupInviteRepository"
import { admitMember, GroupAgentsService } from "../GroupAgentsService"

/** 設定と許可の手続きの決まり（#428 の 1.2）。DB を通す確かめは groupAgents.router.db.test.ts */
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const AT = new Date("2026-12-26T00:00:00Z")

let agents: GroupAgents
let isServerOn: boolean
let notices: [kind: string, userIds: readonly string[]][]
let writes: string[]
let access: { groupId: string; keyId: string; accessValue: string }
let locked: LockedInviteGroup
let service: GroupAgentsService

const member = (userId: string, allowed = false) => ({ userId, isOwner: userId === "A", allowedAt: allowed ? AT : null })

beforeEach(async () => {
  const key = generateGroupKey(GROUP, 1)
  access = { groupId: GROUP, keyId: key.keyId, accessValue: await deriveGroupAccessValue(key) }
  const accessHash = await hashSecretValue(access.accessValue)
  agents = { migratedAt: AT, requestedAt: null, deleteAllowedAt: null, members: [member("A"), member("B"), member("C")] }
  isServerOn = true
  notices = []
  writes = []
  // 使うところだけをまねる
  locked = {
    group: { id: GROUP, currentKeyId: key.keyId, encryptionStartedAt: AT },
    get memberIds() {
      return agents.members.map(({ userId }) => userId)
    },
    key: async (keyId: string) => (keyId === key.keyId ? { id: keyId, accessHash } : null),
    agents: async () => agents,
    saveAgents: async (_: GroupAgents, after: GroupAgents) => {
      writes.push("save")
      agents = after
    },
    clearAgentsAcknowledgements: async () => void writes.push("clear"),
    addNotice: async (userIds: readonly string[], { kind }: { kind: string }) => {
      if (userIds.length > 0) notices.push([kind, userIds])
      writes.push("notice")
    },
    addMember: async (userId: string, { agentsAllowedAt }: { agentsAllowedAt: Date | null }) => {
      writes.push("member")
      agents = { ...agents, members: [...agents.members, { userId, isOwner: false, allowedAt: agentsAllowedAt }] }
    },
  } as unknown as LockedInviteGroup
  const repository = {
    findAgents: async () => agents,
    withInviteLock: async (_: string, { member: id }: { member?: string }, work: (l: LockedInviteGroup) => unknown) =>
      agents.members.some(({ userId }) => userId === id) ? { result: await work(locked) } : null,
  } as unknown as GroupInviteRepository
  service = new GroupAgentsService({ repository, isServerOn: () => isServerOn, now: () => AT })
})

const refused = (code: string) => ({ message: `E2EE_${code}` })
const wrong = () => ({ ...access, accessValue: "A".repeat(43) })

/** 何も書かれていないこと */
async function expectRefused(work: Promise<unknown>, code: string) {
  const before = agents
  await expect(work).rejects.toMatchObject(refused(code))
  expect([agents, notices, writes]).toEqual([before, [], []])
}

describe("オンにする", () => {
  it("オーナーだけが許可したことになり、ほかの人に許可を求める。申し込みの印は、書く前のお知らせの後に消す", async () => {
    await service.enable("A", access)
    expect(await service.get("A", GROUP)).toMatchObject({
      state: "waiting", allowedByMe: true, pendingCount: 2, pendingUserIds: ["B", "C"], deleteAllowed: false,
    })
    expect(notices).toEqual([["group_agents_requested", ["B", "C"]]])
    expect(writes).toEqual(["notice", "clear", "save"])
  })

  // Scenario: 1 人だけのグループはすぐ使える
  it("1 人だけのグループなら、すぐ使える", async () => {
    agents = { ...agents, members: [member("A")] }
    await service.enable("A", access)
    expect(await service.get("A", GROUP)).toMatchObject({ state: "usable", pendingCount: 0 })
    expect(notices).toEqual([])
  })

  // Scenario: 送り直したオンの要求は何も変えない
  it("オンのときに届き直しても、許可もお知らせも申し込みの印も変えない", async () => {
    await service.enable("A", access)
    await service.allow("B", access)
    const [before, sent] = [agents, notices.length]
    writes = []
    await service.enable("A", access)
    expect(agents).toBe(before)
    expect([notices.length, writes]).toEqual([sent, []])
  })

  // Scenario: 暗号化の済んでいないグループではオンにできない
  it("切り替えの途中では断る", async () => {
    agents = { ...agents, migratedAt: null }
    await expectRefused(service.enable("A", access), "GROUP_NOT_MIGRATED")
  })
})

describe("断る", () => {
  // Scenario: メンバーは設定を変えられない
  it("オーナーでなければオン・オフ・削除の許しを変えられず、メンバーでなければ状態も見られない", async () => {
    agents = { ...agents, requestedAt: AT }
    await expectRefused(service.enable("B", access), "GROUP_NOT_OWNER")
    await expectRefused(service.disable("B", GROUP), "GROUP_NOT_OWNER")
    await expectRefused(service.setDelete("B", { ...access, allowed: true }), "GROUP_NOT_OWNER")
    await expectRefused(service.setDelete("B", { groupId: GROUP, allowed: false }), "GROUP_NOT_OWNER")
    await expectRefused(service.get("X", GROUP), "GROUP_NOT_MEMBER")
    await expectRefused(service.allow("X", access), "GROUP_NOT_MEMBER")
    await expectRefused(service.disable("X", GROUP), "GROUP_NOT_MEMBER")
  })

  // Scenario: 鍵を持つことを示せない人は許可できない
  it("通行の値が違えば、オン・許可・削除の許しを断る", async () => {
    await expectRefused(service.enable("A", wrong()), "GROUP_ACCESS_INVALID")
    agents = { ...agents, requestedAt: AT }
    await expectRefused(service.allow("B", wrong()), "GROUP_ACCESS_INVALID")
    await expectRefused(service.setDelete("A", { ...wrong(), allowed: true }), "GROUP_ACCESS_INVALID")
  })

  it("オフのグループでは、許可も、削除の許しも断る", async () => {
    await expectRefused(service.allow("B", access), "GROUP_AGENTS_OFF")
    await expectRefused(service.setDelete("A", { ...access, allowed: true }), "GROUP_AGENTS_OFF")
    await expectRefused(service.setDelete("A", { groupId: GROUP, allowed: false }), "GROUP_AGENTS_OFF")
  })

  it("MCP_SERVER が off なら、始める側だけを断り、止める側はできる", async () => {
    isServerOn = false
    await expectRefused(service.enable("A", access), "AGENTS_SERVER_OFF")
    agents = { ...agents, requestedAt: AT, deleteAllowedAt: AT }
    await expectRefused(service.allow("B", access), "AGENTS_SERVER_OFF")
    await expectRefused(service.setDelete("A", { ...access, allowed: true }), "AGENTS_SERVER_OFF")
    await service.setDelete("A", { groupId: GROUP, allowed: false })
    expect(agents.deleteAllowedAt).toBeNull()
    await service.disable("A", GROUP)
    expect(agents.requestedAt).toBeNull()
  })
})

describe("許可", () => {
  // Scenario: まだの人の名前はオーナーだけに出る
  it("まだの人は、オーナーにだけ ID を返し、ほかの人には数だけを返す", async () => {
    await service.enable("A", access)
    await service.allow("B", access)
    expect(await service.get("A", GROUP)).toMatchObject({ pendingCount: 1, pendingUserIds: ["C"] })
    expect(await service.get("B", GROUP)).toMatchObject({ pendingCount: 1, pendingUserIds: null, allowedByMe: true })
  })

  // Scenario: 使えるようになったことが 1 回だけ届く
  it("最後の 1 人が許可すると、ほかの人に 1 回だけ知らせる", async () => {
    await service.enable("A", access)
    await service.allow("B", access)
    notices = []
    await service.allow("C", access)
    await service.allow("C", access)
    expect(notices).toEqual([["group_agents_enabled", ["A", "B"]]])
  })
})

describe("オフにする", () => {
  // Scenario: オフにすると許可を取り直す / 設定をオフにすると削除の許しも消える
  it("全員の許可と削除の許しが消え、もう一度オンにしても戻らない", async () => {
    await service.enable("A", access)
    await service.allow("B", access)
    await service.allow("C", access)
    await service.setDelete("A", { ...access, allowed: true })
    await service.disable("A", GROUP)
    expect(await service.get("B", GROUP)).toMatchObject({ state: "off", allowedByMe: false, deleteAllowed: false })
    await service.enable("A", access)
    expect(await service.get("A", GROUP)).toMatchObject({
      state: "waiting", pendingUserIds: ["B", "C"], deleteAllowed: false,
    })
  })

  it("オフのときに届き直しても、何も変えない", async () => {
    await service.disable("A", GROUP)
    expect([notices, writes]).toEqual([[], []])
  })
})

describe("削除も許す", () => {
  // Scenario: 削除はオーナーが別に許す
  it("許可を待っている間でも変えられ、ほかの人に 1 回だけ知らせ、許可は変えない", async () => {
    await service.enable("A", access)
    notices = []
    const { members } = agents
    await service.setDelete("A", { ...access, allowed: true })
    await service.setDelete("A", { ...access, allowed: true })
    expect(notices).toEqual([["group_agents_delete_enabled", ["B", "C"]]])
    expect(agents.members).toEqual(members)
    expect(await service.get("B", GROUP)).toMatchObject({ deleteAllowed: true })
    await service.setDelete("A", { groupId: GROUP, allowed: false })
    expect(agents.deleteAllowedAt).toBeNull()
    expect(notices).toHaveLength(1)
  })
})

describe("メンバーに加える", () => {
  const admit = (acknowledged: boolean) => admitMember(locked, "D", { acknowledged, actorId: "A", now: AT })
  const allowedAtOfD = () => agents.members.find(({ userId }) => userId === "D")?.allowedAt

  it("見せてあり、今もオンのときだけ、許可したことになる", async () => {
    agents = { ...agents, requestedAt: AT, members: [member("A", true)] }
    await admit(true)
    expect(allowedAtOfD()).toEqual(AT)
    expect(notices).toEqual([])
  })

  it.each([
    ["見せていない", false, AT],
    ["もうオフ", true, null],
  ] as const)("%s なら、許可は付かない", async (_label, acknowledged, requestedAt) => {
    agents = { ...agents, requestedAt, members: [member("A", true)] }
    await admit(acknowledged)
    expect(allowedAtOfD()).toBeNull()
    expect(notices).toEqual(requestedAt ? [["group_agents_requested", ["D"]]] : [])
    // お知らせは、メンバーの行より先に入れる（ロックの順）
    expect(writes.at(-1)).toBe("member")
  })
})
