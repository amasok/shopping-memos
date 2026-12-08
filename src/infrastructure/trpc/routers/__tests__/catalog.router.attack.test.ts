// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest"

/** catalog.getItems の includeInActiveLists (#263) を壊しにいく */
const svc = vi.hoisted(() => ({ getItems: vi.fn() }))
const isMember = vi.hoisted(() => vi.fn())
const dbSelect = vi.hoisted(() => vi.fn())
const activeRows = vi.hoisted(() => ({ rows: [] as { name: string }[] }))

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/modules/catalog/application/services/CatalogSyncService", () => ({
  CatalogSyncService: class {
    constructor() {
      return svc
    }
  },
}))
vi.mock("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository", () => ({ itemRepository: {} }))
vi.mock("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository", () => ({ tagRepository: {} }))
vi.mock("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository", () => ({ groupRepository: { isMember } }))
vi.mock("@/modules/catalog/application/services/ownership", () => ({ areTagsInScope: vi.fn() }))
vi.mock("@/infrastructure/db/drizzle/client", () => ({
  db: {
    select: (...a: unknown[]) => {
      dbSelect(...a)
      return { from: () => ({ innerJoin: () => ({ where: () => Promise.resolve(activeRows.rows) }) }) }
    },
  },
}))

import { catalogRouter } from "../catalog"
import { getItemsQuerySchema } from "@/shared/schemas/item"

const GID = "22222222-2222-4222-8222-222222222222"
const caller = (userId: string | null = "user-1") => catalogRouter.createCaller({ userId: userId ?? undefined } as never)
const items = [
  { id: "1", name: "牛乳" },
  { id: "2", name: "卵" },
]

beforeEach(() => {
  vi.resetAllMocks()
  activeRows.rows = [{ name: "牛乳" }]
  isMember.mockResolvedValue(true)
  svc.getItems.mockResolvedValue(items)
  vi.spyOn(console, "log").mockImplementation(() => {})
})

describe("getItemsQuerySchema: includeInActiveLists", () => {
  it("省略すると false になる", () => {
    expect(getItemsQuerySchema.parse({}).includeInActiveLists).toBe(false)
  })
  it.each(["true", 1, null, "yes"])("真偽値以外 (%j) は受け付けない", (v) => {
    expect(getItemsQuerySchema.safeParse({ includeInActiveLists: v }).success).toBe(false)
  })
})

describe("catalog.getItems: includeInActiveLists", () => {
  it("未ログインは、フラグがあっても UNAUTHORIZED で何も取らない", async () => {
    await expect(caller(null).getItems({ includeInActiveLists: true })).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    expect(svc.getItems).not.toHaveBeenCalled()
  })

  it("メンバーでないグループは、フラグがあってもリストの DB にも触れず FORBIDDEN", async () => {
    isMember.mockResolvedValue(false)
    await expect(caller().getItems({ groupId: GID, includeInActiveLists: true })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(caller().getItems({ groupId: GID, includeInActiveLists: false })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(svc.getItems).not.toHaveBeenCalled()
    expect(dbSelect).not.toHaveBeenCalled()
  })

  it("フラグがあっても、サービスへ渡す userId・groupId・includePurchased は変わらない", async () => {
    await caller().getItems({ groupId: GID, includePurchased: true, includeInActiveLists: true })
    const withFlag = svc.getItems.mock.calls[0][0]
    svc.getItems.mockClear()
    await caller().getItems({ groupId: GID, includePurchased: true })
    expect(svc.getItems.mock.calls[0][0]).toEqual(withFlag)
    expect(withFlag).toMatchObject({ userId: "user-1", groupId: GID, includePurchased: true })
  })

  it("フラグがあれば、進行中のリストを引かずにサービスの結果をそのまま返す", async () => {
    expect(await caller().getItems({ includeInActiveLists: true })).toEqual(items)
    expect(dbSelect).not.toHaveBeenCalled()
  })

  it("false を明示しても、省略と同じく進行中のリストの商品を除く (個人・グループのどちらも)", async () => {
    expect(await caller().getItems({ includeInActiveLists: false })).toEqual([items[1]])
    expect(await caller().getItems({ groupId: GID, includeInActiveLists: false })).toEqual([items[1]])
    expect(await caller().getItems({})).toEqual([items[1]])
    expect(dbSelect).toHaveBeenCalledTimes(3)
  })
})
