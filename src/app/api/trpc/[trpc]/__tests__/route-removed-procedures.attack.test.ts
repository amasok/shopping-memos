// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"

const getSession = vi.hoisted(() => vi.fn())
const findMany = vi.hoisted(() => vi.fn())
const isMember = vi.hoisted(() => vi.fn())
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: async () => ({ api: { getSession } }) }))
vi.mock("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository", () => ({ tagRepository: { findMany } }))
vi.mock("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository", () => ({ groupRepository: { isMember } }))

import { GET, POST } from "../route"
import { appRouter } from "@/infrastructure/trpc/routers"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"

/**
 * #62 O11: 消した手続きは HTTP でも 404（NOT_FOUND）で、catalog.getTags の認可は HTTP の入口でも効く
 */
const REMOVED = [
  "shopping.getLists", "shopping.getList", "shopping.getListItems", "shopping.createList", "shopping.updateList",
  "shopping.deleteList", "shopping.addItemToList", "shopping.addNewItemToList", "shopping.removeItemFromList",
  "shopping.checkItem", "shopping.finishShopping", "shopping.getHistory", "shopping.getHistoryById",
  "shopping.revertHistory", "shopping.deleteHistory",
  "catalog.getItems", "catalog.getItem", "catalog.createItem", "catalog.updateItem", "catalog.deleteItem",
  "catalog.markItemAsPurchased", "catalog.markItemAsUnpurchased", "catalog.getTag", "catalog.createTag",
  "catalog.updateTag", "catalog.deleteTag",
  // 招待リンク（#300）
  "identity.inviteMember", "identity.acceptInvite",
  // 同期の状態（どの端末も呼ばない。#388）
  "sync.getStatus",
]
const GID = "22222222-2222-4222-8222-222222222222"
const headers = { "content-type": "application/json", "x-real-ip": "198.51.100.9" }

const post = (path: string, json: unknown = {}) =>
  POST(new Request(`http://localhost/api/trpc/${path}`, { method: "POST", headers, body: JSON.stringify({ json }) }))
const get = (path: string, json?: unknown) =>
  GET(new Request(`http://localhost/api/trpc/${path}${json === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify({ json }))}`}`, { headers }))

beforeEach(() => {
  vi.resetAllMocks()
  resetRateLimiters()
  getSession.mockResolvedValue({ user: { id: "user-1" }, session: { createdAt: new Date() } })
  isMember.mockResolvedValue(true)
  findMany.mockResolvedValue([])
})

describe("消した手続きは appRouter にない", () => {
  it("shopping ルーターは appRouter にない", () => {
    expect(Object.keys(appRouter._def.record)).toEqual(expect.not.arrayContaining(["shopping"]))
    expect(Object.keys(appRouter._def.procedures).filter((p) => p.startsWith("shopping."))).toEqual([])
  })

  it("catalog に残る手続きは getTags だけ", () => {
    expect(Object.keys(appRouter._def.procedures).filter((p) => p.startsWith("catalog."))).toEqual(["catalog.getTags"])
  })

  it.each(REMOVED)("%s は POST でも GET でも 404 (NOT_FOUND) で、DB を読まない", async (name) => {
    for (const res of [await post(name), await get(name, {})]) {
      expect(res.status).toBe(404)
      const body = await res.json()
      expect(JSON.stringify(body)).toContain("NOT_FOUND")
    }
    expect(findMany).not.toHaveBeenCalled()
  })

  it("ログインしていなくても、消した手続きは UNAUTHORIZED ではなく 404 になり、存在を区別できる形で漏らさない", async () => {
    getSession.mockResolvedValue(null)
    const res = await post("shopping.finishShopping")
    expect(res.status).toBe(404)
  })

  it("バッチに消した手続きが混ざっても、残っている手続きは通り、消したものだけ NOT_FOUND になる", async () => {
    const res = await GET(
      new Request(
        `http://localhost/api/trpc/catalog.getTags,shopping.getLists?batch=1&input=${encodeURIComponent(JSON.stringify({ 0: { json: {} }, 1: { json: {} } }))}`,
        { headers }
      )
    )
    const body = (await res.json()) as Array<{ result?: unknown; error?: { json?: { data?: { code?: string } } } }>
    expect(body[0].result).toBeDefined()
    expect(body[1].error?.json?.data?.code).toBe("NOT_FOUND")
  })
})

describe("catalog.getTags の認可（HTTP の入口）", () => {
  it("ログインしていないと 401 で、タグを読まない", async () => {
    getSession.mockResolvedValue(null)
    const res = await get("catalog.getTags", {})
    expect(res.status).toBe(401)
    expect(findMany).not.toHaveBeenCalled()
  })

  it("メンバーでないグループの groupId は 403 で、タグを読まない", async () => {
    isMember.mockResolvedValue(false)
    const res = await get("catalog.getTags", { groupId: GID })
    expect(res.status).toBe(403)
    expect(findMany).not.toHaveBeenCalled()
  })

  it("入力に userId を混ぜても、読むのはセッションのユーザーのタグだけ", async () => {
    await get("catalog.getTags", { userId: "victim" })
    expect(findMany).toHaveBeenCalledWith({ userId: "user-1", groupId: undefined })
  })

  it.each([["UUID でない文字列", "not-a-uuid"], ["SQL 風の文字列", "' OR 1=1 --"], ["空文字", ""], ["数値", 123]])(
    "groupId が %s なら 400 で、メンバー確認もタグの読み取りもしない",
    async (_n, groupId) => {
      const res = await get("catalog.getTags", { groupId })
      expect(res.status).toBe(400)
      expect(isMember).not.toHaveBeenCalled()
      expect(findMany).not.toHaveBeenCalled()
    }
  )

  it("groupId が null なら個人のタグとして読む（メンバー確認は要らない）", async () => {
    const res = await get("catalog.getTags", { groupId: null })
    expect(res.status).toBe(200)
    expect(isMember).not.toHaveBeenCalled()
    expect(findMany).toHaveBeenCalledWith({ userId: "user-1", groupId: undefined })
  })

  it("メンバー確認が例外で落ちたら 500 で、タグを返さない（認可を飛ばさない）", async () => {
    isMember.mockRejectedValue(new Error("db down"))
    const res = await get("catalog.getTags", { groupId: GID })
    expect(res.status).toBe(500)
    expect(findMany).not.toHaveBeenCalled()
  })

  it("mutation として POST しても getTags は呼べない（query は GET だけ）", async () => {
    const res = await post("catalog.getTags", {})
    expect(res.status).toBe(405)
    expect(findMany).not.toHaveBeenCalled()
  })
})
