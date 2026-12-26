// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest"
import { deriveGroupAccessValue, generateGroupKey, hashSecretValue } from "@/modules/e2ee/domain/crypto"
import type { GroupAgents } from "../../../domain/groupAgents"
import type {
  GroupInviteRepository,
  JoinRequest,
  LockedInviteGroup,
} from "../../../domain/repositories/GroupInviteRepository"
import { admitMember, GroupAgentsService } from "../GroupAgentsService"
import { GroupInviteService } from "../GroupInviteService"
import { GroupQrService } from "../GroupQrService"

/**
 * 外部のエージェントの許可を、許可していない人のいるまま使える扱いにする道を探す（#428 の 1.2・1.3）。
 * 申し込み・承認・QR・鍵の入れ替え・操作の順番を、DB の代わりのまねで確かめる
 */
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const INVITE = "0b8f1c1e-0000-4000-8000-000000000002"
const AT = new Date("2026-12-26T00:00:00Z")
const PUBLIC_KEY = "public-key"
const PROOF = "A".repeat(43)

let agents: GroupAgents
let requests: Map<string, JoinRequest>
let access: { groupId: string; keyId: string; accessValue: string }
let group: { id: string; currentKeyId: string; encryptionStartedAt: Date; rotationNeededAt: Date | null }
let repository: GroupInviteRepository
let locked: LockedInviteGroup

const member = (userId: string, allowed = false) => ({ userId, isOwner: userId === "A", allowedAt: allowed ? AT : null })
const allowedAtOf = (userId: string) => agents.members.find((other) => other.userId === userId)?.allowedAt

beforeEach(async () => {
  const key = generateGroupKey(GROUP, 1)
  access = { groupId: GROUP, keyId: key.keyId, accessValue: await deriveGroupAccessValue(key) }
  const accessHash = await hashSecretValue(access.accessValue)
  const proofHash = await hashSecretValue(PROOF)
  group = { id: GROUP, currentKeyId: key.keyId, encryptionStartedAt: AT, rotationNeededAt: null }
  agents = { migratedAt: AT, requestedAt: null, deleteAllowedAt: null, members: [member("A")] }
  requests = new Map()
  locked = {
    group,
    name: "家族",
    get memberIds() {
      return agents.members.map(({ userId }) => userId)
    },
    key: async (keyId: string) => (keyId === key.keyId ? { id: keyId, accessHash } : null),
    identities: async (ids: string[]) => new Map(ids.map((id) => [id, { publicKey: PUBLIC_KEY, proofHash }])),
    isOwner: async (userId: string) => userId === "A",
    isInvited: async () => true,
    keyHolderIds: async () => ["A"],
    chainKeys: async () => [],
    findQr: async () => ({ id: "qr", keyId: group.currentKeyId, wrapped: "w", createdBy: "A" }),
    findApprovable: async (_: string, applicantId: string) => requests.get(applicantId) ?? null,
    saveRequest: async (request: JoinRequest) => void requests.set(request.userId, request),
    clearInvitesAndRequests: async (userId: string) => void requests.delete(userId),
    agents: async () => agents,
    saveAgents: async (_: GroupAgents, after: GroupAgents) => void (agents = after),
    clearAgentsAcknowledgements: async () => {
      for (const [id, request] of requests) requests.set(id, { ...request, agentsAcknowledged: false })
    },
    addNotice: async () => {},
    putWrap: async () => {},
    addMember: async (userId: string, { agentsAllowedAt }: { agentsAllowedAt: Date | null }) => {
      agents = { ...agents, members: [...agents.members, { userId, isOwner: false, allowedAt: agentsAllowedAt }] }
    },
  } as unknown as LockedInviteGroup
  repository = {
    findAgents: async () => agents,
    findInviteGroupId: async () => GROUP,
    findQrGroupId: async () => GROUP,
    withInviteLock: async (_: string, { member: id }: { member?: string }, work: (l: LockedInviteGroup) => unknown) =>
      id === undefined || agents.members.some(({ userId }) => userId === id) ? { result: await work(locked) } : null,
  } as unknown as GroupInviteRepository
})

const invites = () =>
  new GroupInviteService({ repository, sendMail: async () => "sent", hashEmail: (email) => email, now: () => AT })
const qr = () => new GroupQrService({ repository, now: () => AT })
const settings = () => new GroupAgentsService({ repository, isServerOn: () => true, now: () => AT })

const request = (userId: string, mark?: true) =>
  invites().requestJoin(userId, {
    inviteId: INVITE,
    identityProof: PROOF,
    publicKey: PUBLIC_KEY,
    agentsAcknowledged: mark,
  })
const approve = (userId: string) =>
  invites().approve("A", { ...access, userId, publicKey: PUBLIC_KEY, sealed: "sealed", memberProof: "p" })
const joinByQr = (userId: string, mark?: true) =>
  qr().join(userId, {
    lookupValue: "A".repeat(43),
    identityProof: PROOF,
    publicKey: PUBLIC_KEY,
    selfWrapped: "self",
    memberProof: "p",
    agentsAcknowledged: mark,
  })

describe("申し込みと承認", () => {
  it.each([
    ["オンで、見せた", true, true, true],
    ["オンで、見せていない", true, undefined, false],
    ["オフで、印だけを付けた", false, true, false],
  ] as const)("%s申し込みの印", async (_label, isOn, mark, expected) => {
    if (isOn) await settings().enable("A", access)
    await request("B", mark)
    expect(requests.get("B")?.agentsAcknowledged).toBe(expected)
  })

  it("オフのときに印を付けて申し込んでも、後でオンになった後の承認は許可にならない", async () => {
    await request("B", true)
    await settings().enable("A", access)
    await approve("B")
    expect(allowedAtOf("B")).toBeNull()
  })

  it("オンのときの印は、オフの後の承認でも、もう一度オンにした後の承認でも、許可にならない", async () => {
    await settings().enable("A", access)
    await request("B", true)
    await request("C", true)
    await settings().disable("A", GROUP)
    await approve("B")
    expect(allowedAtOf("B")).toBeNull()
    await settings().enable("A", access)
    await approve("C")
    expect(allowedAtOf("C")).toBeNull()
    expect((await settings().get("A", GROUP)).state).toBe("waiting")
  })

  it("見せていない申し込みで出し直すと、前の印は残らない", async () => {
    await settings().enable("A", access)
    await request("B", true)
    await request("B")
    await approve("B")
    expect(allowedAtOf("B")).toBeNull()
  })

  it("オンだと見て申し込んだ人の承認は、許可したことになり、使えるまま", async () => {
    await settings().enable("A", access)
    await request("B", true)
    await approve("B")
    expect(allowedAtOf("B")).toEqual(AT)
    expect((await settings().get("A", GROUP)).state).toBe("usable")
  })
})

describe("QR", () => {
  it("開くと、今オンかを返す", async () => {
    expect(await qr().open("B", "A".repeat(43))).toMatchObject({ agentsOn: false })
    await settings().enable("A", access)
    expect(await qr().open("B", "A".repeat(43))).toMatchObject({ agentsOn: true })
  })

  it("印のない参加は許可にならず、同じ人が印を付けて読み直しても付かない", async () => {
    await settings().enable("A", access)
    await joinByQr("B")
    await joinByQr("B", true)
    expect(allowedAtOf("B")).toBeNull()
    expect(agents.members).toHaveLength(2)
  })

  it("許可した人が印なしで読み直しても、許可は消えない", async () => {
    await settings().enable("A", access)
    await joinByQr("B", true)
    await joinByQr("B")
    expect(allowedAtOf("B")).toEqual(AT)
  })
})

describe("鍵が替わった後の古い値", () => {
  it.each([
    ["オン", () => settings().enable("A", access)],
    ["許可", () => settings().allow("A", access)],
    ["削除の許し", () => settings().setDelete("A", { ...access, allowed: true })],
  ])("%sは、前の版の鍵では断り、何も変えない", async (_label, act) => {
    agents = { ...agents, requestedAt: AT }
    group.currentKeyId = "rotated-key"
    const before = agents
    await expect(act()).rejects.toMatchObject({ message: "E2EE_GROUP_KEY_OUTDATED" })
    expect(agents).toBe(before)
  })
})

describe("どの順番で操作しても", () => {
  const USERS = ["A", "B", "C", "D"]

  /** 固定の種の乱数（失敗したら同じ順番で再現する） */
  function sequence(seed: number) {
    let value = seed
    return (below: number) => {
      value = (value * 48271) % 2147483647
      return value % below
    }
  }

  it("使える扱いのときは、今いる全員が、最後のオンより後に自分で許可している", async () => {
    let usableSeen = 0
    for (let seed = 1; seed <= 150; seed++) {
      const random = sequence(seed)
      agents = { migratedAt: AT, requestedAt: null, deleteAllowedAt: null, members: [member("A")] }
      requests = new Map()
      /** 今のオンになってから、本人が許可にあたる操作をした人 */
      let consented = new Set<string>()
      /** 申し込んだときに、今のオンを見せた人 */
      let shown = new Set<string>()
      for (let step = 0; step < 25; step++) {
        const userId = USERS[random(USERS.length)]
        const isMember = agents.members.some((other) => other.userId === userId)
        const isOn = agents.requestedAt !== null
        const mark = random(2) === 0 ? true : undefined
        switch (random(7)) {
          case 0:
            if (userId !== "A") break
            await settings().enable("A", access)
            if (!isOn) [consented, shown] = [new Set(["A"]), new Set()]
            break
          case 1:
            await settings().disable("A", GROUP)
            ;[consented, shown] = [new Set(), new Set()]
            break
          case 2:
            if (!isMember || !isOn) break
            await settings().allow(userId, access)
            consented.add(userId)
            break
          case 3:
            if (isMember) break
            await request(userId, mark)
            if (mark && isOn) shown.add(userId)
            else shown.delete(userId)
            break
          case 4:
            if (isMember || !requests.has(userId)) break
            await approve(userId)
            if (shown.has(userId)) consented.add(userId)
            break
          case 5:
            await joinByQr(userId, mark)
            if (!isMember && mark && isOn) consented.add(userId)
            break
          default:
            if (userId === "A" || !isMember) break
            agents = { ...agents, members: agents.members.filter((other) => other.userId !== userId) }
            consented.delete(userId)
        }
        const { state } = await settings().get("A", GROUP)
        const everyone = agents.members.every((other) => consented.has(other.userId))
        expect({ seed, step, state }).toEqual({
          seed,
          step,
          state: agents.requestedAt === null ? "off" : everyone ? "usable" : "waiting",
        })
        if (state === "usable" && agents.members.length > 1) usableSeen++
      }
    }
    // 使える状態を 1 度も通らない空回りになっていないこと
    expect(usableSeen).toBeGreaterThan(0)
  })

  it("オフのグループに加わった人には、印があっても許可の時刻が残らない", async () => {
    await admitMember(locked, "B", { acknowledged: true, actorId: "A", now: AT })
    expect(allowedAtOf("B")).toBeNull()
  })
})
