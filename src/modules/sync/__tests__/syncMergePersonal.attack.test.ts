// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createFakeTx } from "./helpers/fakeTx"

/**
 * sync.merge はいつも個人の行を作る（#388）。ルーターから本物の DataMergeService まで通して、
 * 余分なキーや古い版の入力でグループの行にならないこと、記録の JSON の形が変わらないことを確かめる
 */
const state = vi.hoisted(() => ({
  fake: null as unknown as ReturnType<typeof import("./helpers/fakeTx").createFakeTx>,
}))

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/modules/e2ee/infrastructure/DrizzleKeySetRepository", () => ({ lockKeySetForWrite: async () => null }))
vi.mock("@/modules/e2ee/infrastructure/groupEncryptionState", async () => (await import("./helpers/encryptedGroups")).encryptedGroups)
vi.mock("@/infrastructure/db/drizzle/client", () => ({
  db: { transaction: (cb: never) => state.fake.db.transaction(cb) },
}))

import { syncRouter } from "@/infrastructure/trpc/routers/sync"

const caller = () => syncRouter.createCaller({ userId: "user-me" })
const AT = "2026-01-01T00:00:00.000Z"
const GROUP = crypto.randomUUID()
const [tagId, itemId, listId, listItemId] = Array.from({ length: 4 }, () => crypto.randomUUID())

// キーの順は入力スキーマと同じ（記録の JSON を文字列で比べる）
const tag = { id: tagId, name: "食品", createdAt: AT }
const item = { id: itemId, name: "牛乳", quantity: 1, tagIds: [tagId], createdAt: AT }
const list = { id: listId, name: "週末", status: "completed", createdAt: AT }
const listItem = { id: listItemId, listId, name: "パン", quantity: 2, tagIds: [tagId], checked: true, createdAt: AT }
const history = { id: crypto.randomUUID(), listId, location: "店", purchasedAt: AT }

/** 全部の段に、グループを指す余分なキーを付けた入力 */
const hostile = <T extends object>(record: T) => ({ ...record, groupId: GROUP, targetGroupId: GROUP, userId: "someone" })
const input = (protocolVersion?: number) => ({
  protocolVersion,
  targetGroupId: GROUP,
  groupId: GROUP,
  data: {
    targetGroupId: GROUP,
    tags: [hostile(tag)],
    items: [hostile(item)],
    lists: [hostile(list)],
    listItems: [hostile(listItem)],
    history: [hostile(history)],
  },
})

beforeEach(() => {
  state.fake = createFakeTx()
})

describe("sync.merge は余分なキーがあっても個人の行を作る（#388）", () => {
  it("どの段のグループの指定も無視し、行にも記録にもグループや他人の ID を入れない", async () => {
    const res = await caller().merge(input(3) as never)

    expect(res.mergeResult.errors).toEqual([])
    expect(res.mergeResult.mergedCounts).toEqual({ tags: 1, items: 1, lists: 1, listItems: 1, history: 1 })
    // 更新の値には SQL が入るので JSON にできない。insert の値と、更新のキーで確かめる
    const inserted = JSON.stringify(state.fake.writes.filter((w) => w.kind === "insert").map((w) => w.values))
    expect(inserted).not.toContain(GROUP)
    expect(inserted).not.toContain("someone")
    const [historyUpdate] = state.fake.writes.filter((w) => w.kind === "update")
    expect(Object.keys(historyUpdate.values as object)).not.toContain("groupId")
    expect(historyUpdate.params).toEqual([listId])

    const payloads = state.fake.writes
      .filter((w) => w.table === "sync_operations")
      .map((w) => (w.values as { payload: string }).payload)
    expect(payloads).toEqual(
      [tag, item, list, listItem, { id: listId, purchasedAt: AT, location: "店" }].map((content) => JSON.stringify(content))
    )
  })

  it("版を省いた古い端末は、グループを指定していても何も書かずに断る", async () => {
    await expect(caller().merge(input(undefined) as never)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
    expect(state.fake.writes).toEqual([])
  })
})
