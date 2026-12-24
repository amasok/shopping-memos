// @vitest-environment node
import "fake-indexeddb/auto"
import { describe, it, expect, beforeEach } from "vitest"
import { db } from "../index"
import { DEFAULT_TAG_NAMES, initializeDefaultTags } from "../tags"

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()))
})

describe("ゲストの初期タグ（Dexie）", () => {
  it("タグが 1 件もないときだけ初期タグを作る", async () => {
    await initializeDefaultTags()
    expect((await db.tags.toArray()).map((t) => t.name).sort()).toEqual([...DEFAULT_TAG_NAMES].sort())
    await initializeDefaultTags()
    expect(await db.tags.count()).toBe(DEFAULT_TAG_NAMES.length)
  })

  it("すでにタグがあれば初期タグを足さない", async () => {
    const now = new Date("2026-03-01T09:00:00Z")
    await db.tags.add({ id: "tag-1", name: "自分のタグ", createdAt: now, updatedAt: now })
    await initializeDefaultTags()
    expect(await db.tags.count()).toBe(1)
  })
})
