// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({ readKeySet: vi.fn(), readOwnChains: vi.fn() }))
vi.mock("@/modules/e2ee/infrastructure/DrizzleKeySetRepository", () => ({ readKeySet: m.readKeySet }))
vi.mock("@/modules/e2ee/infrastructure/DrizzleGroupKeyRepository", () => ({ readOwnChains: m.readOwnChains }))

import { DrizzleMcpItemReader } from "../DrizzleMcpItemReader"

/** list_groups の問い合わせの数と、使えるかの分け方（#455）。実際の SQL は mcp-groups.db.test.ts で確かめる */
const NOW = new Date("2026-12-31T00:00:00Z")
const ME = "me"

/** 1 つの文の結果。from や where を、いくつつなげても同じ結果を返す */
const statement = (rows: unknown[]) => {
  const chain: object = new Proxy({}, {
    get: (_, key) => (key === "then" ? (resolve: (rows: unknown[]) => void) => resolve(rows) : () => chain),
  })
  return chain
}
let results: unknown[][]
const select = vi.fn(() => statement(results.shift() ?? []))
const tx = { select, execute: vi.fn(async () => []) }
const reader = new DrizzleMcpItemReader({
  transaction: (work: (tx: unknown) => unknown) => work(tx),
} as unknown as ConstructorParameters<typeof DrizzleMcpItemReader>[0])

const joined = (id: string) => ({ id, name: "", currentKeyId: `key-${id}` })
const allowed = (groupId: string, userId: string | null = ME, over: object = {}) => ({
  groupId, migratedAt: NOW, requestedAt: NOW, deleteAllowedAt: null, userId, role: "member", allowedAt: NOW, ...over,
})

beforeEach(() => {
  select.mockClear()
  m.readKeySet.mockResolvedValue({ generation: 1, migratedAt: NOW })
  m.readOwnChains.mockReset().mockResolvedValue(new Map())
})

describe("readGroups", () => {
  it("グループの数によらず、設定と許可を 1 回で読み、使えるものだけを元の順で返す", async () => {
    const ids = ["g5", "g1", "g4", "g2", "g3", "gone", "left"]
    results = [
      ids.map(joined),
      [
        allowed("g1"),
        allowed("g1", "other"),
        allowed("g2"),
        allowed("g2", "other", { allowedAt: null }),
        allowed("g3", ME, { requestedAt: null }),
        allowed("g4", ME, { migratedAt: null }),
        allowed("g5"),
        allowed("left", "other"),
      ],
    ]
    const list = await reader.readGroups(ME)
    expect(select).toHaveBeenCalledTimes(2)
    expect(list.groups.map(({ groupId, currentKeyId }) => [groupId, currentKeyId])).toEqual([
      ["g5", "key-g5"],
      ["g1", "key-g1"],
    ])
    expect(list.unavailableCount).toBe(5)
  })

  it("どのグループにも入っていなければ、設定も鍵も読まない", async () => {
    results = [[]]
    expect(await reader.readGroups(ME)).toMatchObject({ groups: [], unavailableCount: 0 })
    expect(select).toHaveBeenCalledTimes(1)
    expect(m.readOwnChains).not.toHaveBeenCalled()
  })

  it("使えるグループがなければ、鍵を読まない", async () => {
    results = [[joined("g1")], [allowed("g1", null)]]
    expect(await reader.readGroups(ME)).toMatchObject({ groups: [], unavailableCount: 1 })
    expect(m.readOwnChains).not.toHaveBeenCalled()
  })
})
