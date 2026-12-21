// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { SyncPushOperation } from "@/shared/schemas/sync"
import { withEmailHash } from "@/test/userRows"

/**
 * 列の暗号化（#297 段階 1）を実 DB で確かめるテスト。
 * insert・select・returning・sync.push・sync.pull・グループのメンバーの一覧・名前の検索と並び・名前で消す処理
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db（テスト用の鍵）
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const ENV_NAMES = ["FIELD_ENCRYPTION_KEYS", "FIELD_ENCRYPTION_ACTIVE_KEY", "FIELD_ENCRYPTION_WRITE"] as const
const savedEnv = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]))
function restoreEnv() {
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name]
    else process.env[name] = savedEnv[name]
  }
}

/** エラーとその cause をたどって、名前の合うものを探す */
function findError(error: unknown, name: string): Error | undefined {
  let current: unknown = error
  for (let i = 0; i < 5 && current; i++) {
    if (current instanceof Error && current.name === name) return current
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

describe.skipIf(!TEST_DB_URL)("列の暗号化（実 DB）", () => {
  const owner = crypto.randomUUID()
  const member = crypto.randomUUID()
  const group = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    raw: import("postgres").Sql
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    items: typeof import("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository").itemRepository
    tags: typeof import("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository").tagRepository
    groups: typeof import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository").groupRepository
    push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
    pull: typeof import("@/modules/sync/application/services/SyncPullService").syncPullService
    merge: typeof import("@/modules/sync/application/services/DataMergeService").dataMergeService
    scope: typeof import("@/modules/shopping/application/services/catalogItemScope")
    cipher: typeof import("@/infrastructure/crypto/fieldCipher")
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      raw: postgres(TEST_DB_URL!, { max: 2, prepare: false, onnotice: () => {} }),
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      items: (await import("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository")).itemRepository,
      tags: (await import("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository")).tagRepository,
      groups: (await import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository")).groupRepository,
      push: (await import("@/modules/sync/application/services/SyncPushService")).syncPushService,
      pull: (await import("@/modules/sync/application/services/SyncPullService")).syncPullService,
      merge: (await import("@/modules/sync/application/services/DataMergeService")).dataMergeService,
      scope: await import("@/modules/shopping/application/services/catalogItemScope"),
      cipher: await import("@/infrastructure/crypto/fieldCipher"),
    }
    const { db, schema } = ctx
    await db.insert(schema.users).values(withEmailHash([
      { id: owner, email: `${owner}@example.com`, name: "はなこ" },
      { id: member, email: `${member}@example.com`, name: "たろう" },
    ]))
    await db.insert(schema.groups).values({ id: group, name: "家族", inviteCode: group.slice(0, 8).toUpperCase() })
    await db.insert(schema.groupMembers).values([
      { id: crypto.randomUUID(), groupId: group, userId: owner, role: "owner" },
      { id: crypto.randomUUID(), groupId: group, userId: member },
    ])
  })

  afterEach(() => {
    restoreEnv()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    if (!ctx) return
    restoreEnv()
    const { db, schema, drizzle } = ctx
    await db.delete(schema.syncOperations).where(drizzle.inArray(schema.syncOperations.userId, [owner, member]))
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, [owner, member]))
    await db.delete(schema.groups).where(drizzle.eq(schema.groups.id, group))
    await ctx.raw.end()
  })

  /** 暗号化されずに DB に入っている値（Drizzle の列の型を通さない） */
  async function rawRow(table: string, id: string): Promise<Record<string, string | null>> {
    const rows = await ctx.raw`SELECT * FROM ${ctx.raw(table)} WHERE id = ${id}`
    return rows[0] as Record<string, string | null>
  }

  /** 別の利用者の名前の空間で商品を作る（ほかのテストの商品と混ざらないように） */
  async function newOwner() {
    const id = crypto.randomUUID()
    await ctx.db.insert(ctx.schema.users).values(withEmailHash({ id, email: `${id}@example.com` }))
    return id
  }

  async function insertItem(userId: string, name: string, memo: string | null = null) {
    const id = crypto.randomUUID()
    const [row] = await ctx.db
      .insert(ctx.schema.items)
      .values({ id, name, memo, userId })
      .returning({ name: ctx.schema.items.name, memo: ctx.schema.items.memo })
    return { id, returned: row }
  }

  describe("保存と読み出し", () => {
    it("商品の名前とメモは暗号文で保存され、読むと元の値が返る", async () => {
      const { id, returned } = await insertItem(owner, "牛乳", "低脂肪")
      expect(returned).toEqual({ name: "牛乳", memo: "低脂肪" })
      const raw = await rawRow("items", id)
      for (const value of [raw.name, raw.memo]) {
        expect(value).toMatch(/^s1\.1\./)
        expect(value).not.toContain("牛乳")
        expect(value).not.toContain("低脂肪")
      }
      const [read] = await ctx.db.select().from(ctx.schema.items).where(ctx.drizzle.eq(ctx.schema.items.id, id))
      expect(read).toMatchObject({ name: "牛乳", memo: "低脂肪" })
    })

    it("同じ値を 2 回暗号化すると違う暗号文になる", async () => {
      const a = await insertItem(owner, "牛乳")
      const b = await insertItem(owner, "牛乳")
      expect((await rawRow("items", a.id)).name).not.toBe((await rawRow("items", b.id)).name)
      const rows = await ctx.db
        .select({ name: ctx.schema.items.name })
        .from(ctx.schema.items)
        .where(ctx.drizzle.inArray(ctx.schema.items.id, [a.id, b.id]))
      expect(rows.map((r) => r.name)).toEqual(["牛乳", "牛乳"])
    })

    it("NULL のメモは NULL のまま保存する", async () => {
      const { id, returned } = await insertItem(owner, "卵")
      expect(returned.memo).toBeNull()
      expect((await rawRow("items", id)).memo).toBeNull()
    })

    it.each([["牛乳"], ["s1.2"]])(
      "暗号化が必須になった後は平文の値（%s）を読むとエラーにし、応答とログに値を出さない",
      async (plainName) => {
        const user = await newOwner()
        await ctx.raw`INSERT INTO items (id, name, user_id) VALUES (${crypto.randomUUID()}, ${plainName}, ${user})`
        await insertItem(user, "卵")
        const log = vi.spyOn(console, "error").mockImplementation(() => {})
        for (const read of [
          () => ctx.items.findMany({ userId: user, includePurchased: true }),
          () => ctx.pull.pull(user, undefined),
        ]) {
          let caught: unknown
          try {
            await read()
          } catch (e) {
            caught = e
          }
          expect(findError(caught, "EncryptedValueError")).toBeDefined()
          const text = JSON.stringify(caught, Object.getOwnPropertyNames(caught as object))
          expect(text).not.toContain("牛乳")
        }
        expect(log.mock.calls.flat().join(" ")).not.toContain("牛乳")
      }
    )

    it("消した切り替え FIELD_ENCRYPTION_WRITE が off で残っていても暗号化して保存する", async () => {
      process.env.FIELD_ENCRYPTION_WRITE = "off"
      const { id, returned } = await insertItem(owner, "牛乳")
      expect(returned.name).toBe("牛乳")
      expect((await rawRow("items", id)).name).toMatch(/^s1\.1\./)
    })

    it("暗号文の形の入力も暗号化して保存し、一覧と sync.pull はエラーにならない", async () => {
      const user = await newOwner()
      const input = `s1.1.${"A".repeat(38)}`
      const { id } = await insertItem(user, input)
      const stored = (await rawRow("items", id)).name as string
      expect(stored).not.toBe(input)
      expect(ctx.cipher.isEnvelope(stored)).toBe(true)
      expect((await ctx.items.findMany({ userId: user })).map((i) => i.name)).toEqual([input])
      const page = await ctx.pull.pull(user, undefined)
      expect(JSON.stringify(page)).toContain(input)
    })

    it("鍵の版のない暗号文はエラーになり、応答とログに暗号文を出さない", async () => {
      const user = await newOwner()
      const { resolveFieldKeyring } = await import("@/infrastructure/crypto/keyring")
      const k9 = Buffer.alloc(32, 9).toString("base64")
      const v9 = ctx.cipher.encryptField(
        "牛乳",
        ctx.cipher.fieldAad("items", "name"),
        resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `9:${k9}`, FIELD_ENCRYPTION_ACTIVE_KEY: "9" })
      )
      await ctx.raw`INSERT INTO items (id, name, user_id) VALUES (${crypto.randomUUID()}, ${v9}, ${user})`
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      let caught: unknown
      try {
        await ctx.items.findMany({ userId: user })
      } catch (e) {
        caught = e
      }
      const error = findError(caught, "EncryptedValueError")
      expect(error).toBeDefined()
      expect(String((caught as Error).message)).not.toContain(v9)
      expect(error!.message).toContain("items.name")
      expect(log.mock.calls.flat().join(" ")).not.toContain(v9)
    })

    it.each([
      ["有効な版の鍵がない", { FIELD_ENCRYPTION_ACTIVE_KEY: "2" }],
      ["鍵が 32 バイトでない", { FIELD_ENCRYPTION_KEYS: `1:${Buffer.alloc(16).toString("base64")}` }],
      [
        "同じ版が 2 回ある",
        { FIELD_ENCRYPTION_KEYS: `1:${Buffer.alloc(32, 1).toString("base64")},1:${Buffer.alloc(32, 2).toString("base64")}` },
      ],
    ])("鍵の設定がおかしいと書き込みを断る（%s）", async (_label, env) => {
      restoreEnv()
      Object.assign(process.env, env)
      const id = crypto.randomUUID()
      let caught: unknown
      try {
        await ctx.db.insert(ctx.schema.items).values({ id, name: "牛乳", userId: owner })
      } catch (e) {
        caught = e
      }
      expect(findError(caught, "FieldEncryptionConfigError")).toBeDefined()
      for (const value of Object.values(env)) {
        expect(String((caught as Error).message)).not.toContain(value.split(":")[1] ?? value)
      }
      restoreEnv()
      expect(await ctx.raw`SELECT id FROM items WHERE id = ${id}`).toHaveLength(0)
    })
  })

  describe("同期", () => {
    const op = (over: Partial<SyncPushOperation> & Pick<SyncPushOperation, "entity" | "type">): SyncPushOperation => ({
      opId: crypto.randomUUID(),
      entityId: crypto.randomUUID(),
      clientTime: "2026-01-01T00:00:00.000Z",
      ...over,
    })

    it("sync.push の操作の記録は暗号文で保存され、再送には最初の結果を返す", async () => {
      const user = await newOwner()
      const create = op({ entity: "item", type: "create", patch: { name: "秘密の買い物", memo: "メモ" } })
      const first = await ctx.push.push(user, [create])
      expect(first.results[0]).toMatchObject({ status: "applied" })
      const logs = await ctx.raw<{ payload: string }[]>`SELECT payload FROM sync_operations WHERE user_id = ${user}`
      expect(logs.length).toBeGreaterThan(0)
      for (const { payload } of logs) {
        expect(payload).toMatch(/^s1\.1\./)
        expect(payload).not.toContain("秘密の買い物")
      }
      const again = await ctx.push.push(user, [{ ...create, patch: { name: "再送" } }])
      expect(again.results[0]).toEqual({ opId: create.opId, status: "duplicate", reason: "applied" })
      expect((await rawRow("items", create.entityId)).name).not.toContain("再送")
    })

    it("sync.pull で返す行の名前・メモ・購入場所は平文になる", async () => {
      const user = await newOwner()
      const tag = op({ entity: "tag", type: "create", patch: { name: "食品" } })
      const item = op({ entity: "item", type: "create", patch: { name: "牛乳", memo: "低脂肪" } })
      expect((await ctx.push.push(user, [tag, item])).results.map((r) => r.status)).toEqual(["applied", "applied"])
      const listId = crypto.randomUUID()
      await ctx.db
        .insert(ctx.schema.shoppingLists)
        .values({ id: listId, name: "週末", location: "スーパー", userId: user })
      await ctx.db
        .insert(ctx.schema.listItems)
        .values({ id: crypto.randomUUID(), listId, name: "卵", memo: "10 個", userId: user })
      expect((await rawRow("shopping_lists", listId)).location).toMatch(/^s1\./)

      const page = await ctx.pull.pull(user, undefined)
      const text = JSON.stringify(page)
      expect(text).not.toMatch(/"s1\.\d+\./)
      for (const plain of ["食品", "牛乳", "低脂肪", "週末", "スーパー", "卵", "10 個"]) {
        expect(text).toContain(plain)
      }
    })
  })

  describe("グループとユーザー", () => {
    it("グループの名前とメンバーの表示名は暗号文で保存され、メンバーの一覧には平文で出る", async () => {
      expect((await rawRow("groups", group)).name).toMatch(/^s1\./)
      expect((await rawRow("users", member)).name).toMatch(/^s1\./)
      const members = await ctx.groups.findMembers(group)
      expect(members.map((m) => m.user.name).sort()).toEqual(["たろう", "はなこ"].sort())
      const mine = await ctx.groups.findByUserId(owner)
      expect(mine.find((g) => g.id === group)?.name).toBe("家族")
    })
  })

  describe("名前の検索と並び（アプリで比べる）", () => {
    it("名前の一部で商品を探せる", async () => {
      const user = await newOwner()
      for (const name of ["牛乳", "豆乳", "卵"]) await insertItem(user, name)
      const found = await ctx.items.findMany({ userId: user, searchText: "乳" })
      expect(found.map((i) => i.name).sort()).toEqual(["牛乳", "豆乳"].sort())
    })

    it("% と _ は文字そのものとして探す", async () => {
      const user = await newOwner()
      for (const name of ["100%ジュース", "りんご"]) await insertItem(user, name)
      expect((await ctx.items.findMany({ userId: user, searchText: "%" })).map((i) => i.name)).toEqual(["100%ジュース"])
      expect(await ctx.items.findMany({ userId: user, searchText: "_" })).toEqual([])
    })

    it("サーバーのタグの一覧も名前の文字コードの順に出す", async () => {
      const user = await newOwner()
      for (const name of ["食品", "日用品", "Banana", "apple"]) {
        await ctx.db.insert(ctx.schema.tags).values({ id: crypto.randomUUID(), name, userId: user })
      }
      const tags = await ctx.tags.findMany({ userId: user })
      expect(tags.map((t) => t.name)).toEqual(["Banana", "apple", "日用品", "食品"])
    })
  })

  describe("名前で比べる処理", () => {
    it("リストと一緒に同じスコープの同じ名前の商品を削除する（名前の違う商品と別のスコープは残す）", async () => {
      const user = await newOwner()
      const milk = await insertItem(user, "牛乳")
      const egg = await insertItem(user, "卵")
      const other = await insertItem(owner, "牛乳")
      const ids = await ctx.db.transaction((tx) =>
        ctx.scope.deleteScopedItemsByName(tx, { userId: user, groupId: null }, "牛乳")
      )
      expect(ids).toEqual([milk.id])
      const deleted = await ctx.raw<{ id: string; deleted_at: Date | null }[]>`
        SELECT id, deleted_at FROM items WHERE id IN ${ctx.raw([milk.id, egg.id, other.id])}`
      const byId = new Map(deleted.map((r) => [r.id, r.deleted_at]))
      expect(byId.get(milk.id)).not.toBeNull()
      expect(byId.get(egg.id)).toBeNull()
      expect(byId.get(other.id)).toBeNull()
    })

    it("名前で消す間に名前を変えた商品は消さない", async () => {
      const user = await newOwner()
      const renamed = await insertItem(user, "牛乳")
      const kept = await insertItem(user, "牛乳")
      const { drizzle: drizzleClient } = await import("drizzle-orm/postgres-js")
      const postgres = (await import("postgres")).default
      const otherClient = postgres(TEST_DB_URL!, { max: 1, prepare: false, onnotice: () => {} })
      const otherDb = drizzleClient(otherClient, { schema: ctx.schema })
      try {
        let release!: () => void
        const hold = new Promise<void>((r) => (release = r))
        let locked!: () => void
        const lockedP = new Promise<void>((r) => (locked = r))
        // 別の要求が名前を「豆乳」に変える（コミットの前に、行のロックを持ったまま待つ）
        const rename = otherDb.transaction(async (tx) => {
          await tx
            .update(ctx.schema.items)
            .set({ name: "豆乳" })
            .where(ctx.drizzle.eq(ctx.schema.items.id, renamed.id))
          locked()
          await hold
        })
        await lockedP
        const deleting = ctx.db.transaction((tx) =>
          ctx.scope.deleteScopedItemsByName(tx, { userId: user, groupId: null }, "牛乳")
        )
        // 名前で消す側が行のロックを待つまで少し待ってから、名前の変更をコミットする
        await new Promise((r) => setTimeout(r, 300))
        release()
        await rename
        const ids = await deleting
        expect(ids).toEqual([kept.id])
        const [row] = await ctx.db
          .select({ name: ctx.schema.items.name, deletedAt: ctx.schema.items.deletedAt })
          .from(ctx.schema.items)
          .where(ctx.drizzle.eq(ctx.schema.items.id, renamed.id))
        expect(row).toEqual({ name: "豆乳", deletedAt: null })
      } finally {
        await otherClient.end()
      }
    })

    it("ゲストのデータのマージで同じ名前の個人のタグを使い回し、ゲストの同じ名前のタグ 2 つはサーバーで 1 つになる", async () => {
      const user = await newOwner()
      const existing = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.tags).values({ id: existing, name: "食品", userId: user })
      const now = new Date()
      const guestA = crypto.randomUUID()
      const guestB = crypto.randomUUID()
      const guestC = crypto.randomUUID()
      const guestD = crypto.randomUUID()
      const itemA = crypto.randomUUID()
      const itemC = crypto.randomUUID()
      const itemD = crypto.randomUUID()
      const result = await ctx.merge.merge(user, {
        tags: [
          { id: guestA, name: "食品", createdAt: now },
          { id: guestC, name: "日用品", createdAt: now },
          { id: guestD, name: "日用品", createdAt: now },
          { id: guestB, name: "食品", createdAt: now },
        ],
        items: [
          { id: itemA, name: "牛乳", quantity: 1, tagIds: [guestA, guestB], createdAt: now },
          { id: itemC, name: "洗剤", quantity: 1, tagIds: [guestC], createdAt: now },
          { id: itemD, name: "石けん", quantity: 1, tagIds: [guestD], createdAt: now },
        ],
        lists: [],
        listItems: [],
        history: [],
      })
      expect(result.failedCount).toBe(0)
      const tags = await ctx.db
        .select({ id: ctx.schema.tags.id, name: ctx.schema.tags.name })
        .from(ctx.schema.tags)
        .where(ctx.drizzle.eq(ctx.schema.tags.userId, user))
      expect(tags.filter((t) => t.name === "食品").map((t) => t.id)).toEqual([existing])
      expect(tags.filter((t) => t.name === "日用品").map((t) => t.id)).toEqual([guestC])
      const links = await ctx.db
        .select()
        .from(ctx.schema.itemTags)
        .where(ctx.drizzle.inArray(ctx.schema.itemTags.itemId, [itemA, itemC, itemD]))
      expect(links.map((l) => `${l.itemId}:${l.tagId}`).sort()).toEqual(
        [`${itemA}:${existing}`, `${itemC}:${guestC}`, `${itemD}:${guestC}`].sort()
      )
    })
  })
})
