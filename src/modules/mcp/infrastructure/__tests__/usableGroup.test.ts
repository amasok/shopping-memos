// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { GroupAgents } from "@/modules/e2ee/domain/groupAgents"
import type { SyncPushOperation } from "@/shared/schemas/sync"

const readGroupAgents = vi.hoisted(() => vi.fn())
vi.mock("@/modules/e2ee/infrastructure/groupAgents", () => ({ readGroupAgents }))

import { guardAgentWrites } from "../usableGroup"

/** グループに書く操作ごとの確かめ（#428）。ロックとの組み合わせは mcp-group-write.db.test.ts で確かめる */
const now = new Date("2026-12-26T00:00:00Z")
const tx = {} as DbTransaction
const guard = guardAgentWrites("me", "group")
const refuse = (type: SyncPushOperation["type"]) =>
  guard.refuse(tx, { opId: "op", entity: "item", entityId: "item", type, clientTime: now.toISOString() })

let agents: GroupAgents

beforeEach(() => {
  agents = {
    migratedAt: now,
    requestedAt: now,
    deleteAllowedAt: now,
    members: [
      { userId: "owner", isOwner: true, allowedAt: now },
      { userId: "me", isOwner: false, allowedAt: now },
    ],
  }
  readGroupAgents.mockReset().mockImplementation(async () => agents)
})

describe("guardAgentWrites", () => {
  it("使えるグループなら、書くのと同じトランザクションで確かめて通す", async () => {
    expect(guard.groupId).toBe("group")
    for (const type of ["create", "update", "delete"] as const) expect(await refuse(type)).toBeNull()
    expect(readGroupAgents).toHaveBeenCalledWith(tx, "group")
  })

  // Scenario: オーナーが削除を許したグループの商品だけ消せる
  it("オーナーが削除を許していなければ、削除だけを断る", async () => {
    agents = { ...agents, deleteAllowedAt: null }
    expect(await refuse("delete")).toBe("group_delete_off")
    expect(await refuse("create")).toBeNull()
    expect(await refuse("update")).toBeNull()
  })

  it.each<[string, (usable: GroupAgents) => GroupAgents | null]>([
    ["オフ", (usable) => ({ ...usable, requestedAt: null })],
    ["暗号化の前", (usable) => ({ ...usable, migratedAt: null })],
    ["許可していない人がいる", (usable) => ({ ...usable, members: [usable.members[1], { ...usable.members[0], allowedAt: null }] })],
    ["本人が抜けた", (usable) => ({ ...usable, members: [usable.members[0]] })],
    ["グループがない", () => null],
  ])("%s なら、どの操作も同じ理由で断る", async (_, change) => {
    agents = change(agents) as GroupAgents
    for (const type of ["create", "update", "delete"] as const) expect(await refuse(type)).toBe("group_unavailable")
  })
})
