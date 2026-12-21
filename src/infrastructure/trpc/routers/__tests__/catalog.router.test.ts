// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest"

const findMany = vi.hoisted(() => vi.fn())
const isMember = vi.hoisted(() => vi.fn())

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository", () => ({ tagRepository: { findMany } }))
vi.mock("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository", () => ({
  groupRepository: { isMember },
}))

import { catalogRouter } from "../catalog"

const GID = "22222222-2222-4222-8222-222222222222"

const caller = (userId: string | null = "user-1") => catalogRouter.createCaller({ userId: userId ?? undefined } as never)

beforeEach(() => {
  vi.resetAllMocks()
  isMember.mockResolvedValue(true)
})

/**
 * catalog に残る手続きはタグの一覧だけ（#62 O11。ゲストのデータの取り込みの前に、端末が自分のタグを読む）
 */
describe("catalog.getTags", () => {
  it("ログインしていないと UNAUTHORIZED で、タグを読まない", async () => {
    await expect(caller(null).getTags({})).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    expect(findMany).not.toHaveBeenCalled()
  })

  it("メンバーでないグループは FORBIDDEN で、タグを読まない", async () => {
    isMember.mockResolvedValue(false)
    await expect(caller().getTags({ groupId: GID })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(findMany).not.toHaveBeenCalled()
  })

  it("個人のタグを、リポジトリの結果の順のまま返す（並べるのは端末）", async () => {
    findMany.mockResolvedValue([{ id: "b", name: "食品" }, { id: "a", name: "日用品" }])
    expect(await caller().getTags({})).toEqual([{ id: "b", name: "食品" }, { id: "a", name: "日用品" }])
    expect(findMany).toHaveBeenCalledWith({ userId: "user-1", groupId: undefined })
  })

  it("グループのメンバーなら、そのグループのタグを読む", async () => {
    findMany.mockResolvedValue([])
    await caller().getTags({ groupId: GID })
    expect(findMany).toHaveBeenCalledWith({ userId: "user-1", groupId: GID })
  })
})

describe("catalog の消した手続き（#62 O11）", () => {
  it.each(["getItems", "getItem", "createItem", "updateItem", "deleteItem", "markItemAsPurchased", "markItemAsUnpurchased", "getTag", "createTag", "updateTag", "deleteTag"])(
    "%s はもうない",
    (name) => {
      expect(Object.keys(catalogRouter._def.procedures)).not.toContain(name)
    }
  )
})
