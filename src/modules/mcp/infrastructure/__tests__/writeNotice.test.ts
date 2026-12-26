// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import type { SealedValue } from "@/modules/e2ee/domain/crypto"
import type { GroupAgents } from "@/modules/e2ee/domain/groupAgents"
import type { GroupEncryption } from "@/modules/e2ee/domain/groupEncryption"

const m = vi.hoisted(() => ({ order: [] as string[], lock: vi.fn(), readGroupAgents: vi.fn(), add: vi.fn() }))
vi.mock("@/modules/e2ee/infrastructure/groupEncryptionState", () => ({ lockGroupsForWrite: m.lock }))
vi.mock("@/modules/e2ee/infrastructure/groupAgents", () => ({ readGroupAgents: m.readGroupAgents }))
vi.mock("@/modules/notifications/infrastructure/runWithNotices", () => ({
  runWithNotices: (_db: unknown, work: (tx: unknown, notices: unknown) => unknown) => work(tx, { add: m.add }),
}))

import { noteMcpWrite } from "../writeNotice"

/** エージェントが書く前に残すお知らせの、相手と種類と断り方（#428）。DB まで通すのは mcp-group-write.db.test.ts */
const now = new Date("2026-12-26T00:00:00Z")
const KEY = "AAAAAAAAAAAAAAAA"
const sealedBy = (keyId: string) => ({ id: "id-1", value: `e1.g${keyId}.${"A".repeat(64)}` as SealedValue, count: 1 })
let tokens: { id: string }[]
const tx = { select: () => ({ from: () => ({ where: async () => tokens }) }) }
const by = { userId: "me", tokenId: "token" }
const note = (over: Partial<Parameters<typeof noteMcpWrite>[2]> = {}) =>
  noteMcpWrite({} as DrizzleDB, by, { kind: "mcp_items_added", itemCount: 2, groupId: "group", groupKeyId: KEY, ...over })

let agents: GroupAgents
let group: GroupEncryption

beforeEach(() => {
  tokens = [{ id: "token" }]
  m.order.length = 0
  agents = {
    migratedAt: now,
    requestedAt: now,
    deleteAllowedAt: now,
    members: [
      { userId: "owner", isOwner: true, allowedAt: now },
      { userId: "me", isOwner: false, allowedAt: now },
    ],
  }
  group = { id: "group", currentKeyId: KEY, encryptionStartedAt: now, migratedAt: now, rotationNeededAt: null }
  m.lock.mockReset().mockImplementation(async () => {
    m.order.push("lock")
    return new Map([["group", group]])
  })
  m.readGroupAgents.mockReset().mockImplementation(async () => {
    m.order.push("read")
    return agents
  })
  m.add.mockReset().mockImplementation(async () => void m.order.push("add"))
})

describe("noteMcpWrite", () => {
  it("個人の商品なら、グループを見ずに、本人だけに残す", async () => {
    expect(await note({ groupId: undefined })).toBeNull()
    expect(m.add).toHaveBeenCalledExactlyOnceWith(["me"], { kind: "mcp_items_added", itemCount: 2 }, expect.any(Date))
    expect(m.order).toEqual(["add"])
  })

  // Scenario: グループの商品の操作は全員に届く
  it("グループの行をロックしてから確かめ、今のメンバーの全員に、だれの操作かを付けて残す", async () => {
    const deletedNames = sealedBy(KEY)
    expect(await note()).toBeNull()
    expect(m.order).toEqual(["lock", "read", "add"])
    await note({ kind: "mcp_items_updated" })
    await note({ kind: "mcp_items_deleted", deletedNames })
    const action = { userId: "me", itemCount: 2 }
    expect(m.add.mock.calls.map(([userIds, notice]) => [userIds, notice])).toEqual([
      [["owner", "me"], { kind: "group_agent_items_added", groupId: "group", by: action }],
      [["owner", "me"], { kind: "group_agent_items_updated", groupId: "group", by: action }],
      [["owner", "me"], { kind: "group_agent_items_deleted", groupId: "group", by: { ...action, deleted: deletedNames } }],
    ])
  })

  // Scenario: グループのリストの作成は持ち主だけに届く
  it("グループのリストの作成は、グループを付けずに、持ち主だけに残す", async () => {
    expect(await note({ kind: "mcp_list_created", itemCount: 1 })).toBeNull()
    expect(m.add).toHaveBeenCalledExactlyOnceWith(["me"], { kind: "mcp_list_created", itemCount: 1 }, expect.any(Date))
  })

  it.each<[string, () => void, string]>([
    ["トークンが使えない", () => (tokens = []), "group_unavailable"],
    ["オフになった", () => (agents.requestedAt = null), "group_unavailable"],
    ["本人が抜けた", () => (agents.members = agents.members.slice(0, 1)),"group_unavailable"],
    ["グループが消えた", () => m.lock.mockResolvedValue(new Map()), "group_unavailable"],
    ["削除の許しがなくなった", () => (agents.deleteAllowedAt = null), "group_delete_off"],
    ["鍵の入れ替え待ちになった", () => (group.rotationNeededAt = now), "group_key_changing"],
    ["鍵が替わった", () => (group.currentKeyId = "BBBBBBBBBBBBBBBB"), "group_key_changing"],
  ])("消す前に%sら、だれにも残さずに理由を返す", async (_, change, reason) => {
    change()
    expect(await note({ kind: "mcp_items_deleted", deletedNames: sealedBy(KEY) })).toBe(reason)
    expect(m.add).not.toHaveBeenCalled()
  })

  it.each(["mcp_items_added", "mcp_items_updated", "mcp_list_created"] as const)(
    "%s: 値を包んだ鍵が今の鍵でないか、鍵の ID がなければ、だれにも残さずに断る",
    async (kind) => {
      for (const groupKeyId of ["BBBBBBBBBBBBBBBB", null, undefined]) {
        expect(await note({ kind, groupKeyId })).toBe("group_key_changing")
      }
      group.currentKeyId = null
      expect(await note({ kind, groupKeyId: null })).toBe("group_key_changing")
      expect(m.add).not.toHaveBeenCalled()
    }
  )

  it("今のグループの鍵の暗号文でない名前は、残さない", async () => {
    for (const value of ["卵", `e1.p1.${"A".repeat(64)}`, sealedBy("BBBBBBBBBBBBBBBB").value]) {
      const deletedNames = { id: "id-1", value: value as SealedValue, count: 1 }
      expect(await note({ kind: "mcp_items_deleted", deletedNames })).toBe("group_key_changing")
    }
    expect(m.add).not.toHaveBeenCalled()
  })
})
