// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { SyncPushOperation } from "@/shared/schemas/sync"
import { withEmailHash } from "@/test/userRows"

/**
 * 列の暗号化（#297 段階 1）の壊しにいく側のテスト（実 DB）。
 * 改ざん・別の列の暗号文・暗号文の形の入力・鍵の誤設定・名前の候補の照合・マージの Map
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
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

function findError(error: unknown, name: string): Error | undefined {
  let current: unknown = error
  for (let i = 0; i < 5 && current; i++) {
    if (current instanceof Error && current.name === name) return current
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

describe.skipIf(!TEST_DB_URL)("列の暗号化の攻撃（実 DB）", () => {
  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    raw: import("postgres").Sql
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    tags: typeof import("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository").tagRepository
    push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
    pull: typeof import("@/modules/sync/application/services/SyncPullService").syncPullService
    merge: typeof import("@/modules/sync/application/services/DataMergeService").dataMergeService
    scope: typeof import("@/modules/shopping/application/services/catalogItemScope")
  }
  let ctx: Ctx
  const createdUsers: string[] = []

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      raw: postgres(TEST_DB_URL!, { max: 2, prepare: false, onnotice: () => {} }),
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      tags: (await import("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository")).tagRepository,
      push: (await import("@/modules/sync/application/services/SyncPushService")).syncPushService,
      pull: (await import("@/modules/sync/application/services/SyncPullService")).syncPullService,
      merge: (await import("@/modules/sync/application/services/DataMergeService")).dataMergeService,
      scope: await import("@/modules/shopping/application/services/catalogItemScope"),
    }
  })

  afterEach(() => {
    restoreEnv()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    if (!ctx) return
    restoreEnv()
    const { db, schema, drizzle } = ctx
    if (createdUsers.length > 0) {
      await db.delete(schema.syncOperations).where(drizzle.inArray(schema.syncOperations.userId, createdUsers))
      await db.delete(schema.users).where(drizzle.inArray(schema.users.id, createdUsers))
    }
    await ctx.raw.end()
  })

  async function newUser(name: string | null = null) {
    const id = crypto.randomUUID()
    await ctx.db.insert(ctx.schema.users).values(withEmailHash({ id, email: `${id}@example.com`, name }))
    createdUsers.push(id)
    return id
  }

  async function insertItem(userId: string, name: string, memo: string | null = null) {
    const id = crypto.randomUUID()
    await ctx.db.insert(ctx.schema.items).values({ id, name, memo, userId })
    return id
  }

  async function raw(table: string, id: string) {
    return (await ctx.raw`SELECT * FROM ${ctx.raw(table)} WHERE id = ${id}`)[0] as Record<string, string | null>
  }

  function flip(envelope: string) {
    const i = envelope.length - 6
    return envelope.slice(0, i) + (envelope[i] === "A" ? "B" : "A") + envelope.slice(i + 1)
  }

  /** ユーザーの論理削除されていない商品を読む（列の復号を通す。サーバーの商品の一覧は #62 O11 で消した） */
  function readItems(userId: string) {
    const { db, schema, drizzle } = ctx
    return db
      .select()
      .from(schema.items)
      .where(drizzle.and(drizzle.eq(schema.items.userId, userId), drizzle.isNull(schema.items.deletedAt)))
  }

  describe("11 列がすべて暗号文で保存される（平文が DB に残らない）", () => {
    it("各テーブルの行を丸ごと文字列にしても、書いた値が見つからない", async () => {
      const marker = `秘密${crypto.randomUUID().slice(0, 8)}`
      const user = await newUser(`${marker}-user`)
      const groupId = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.groups).values({ id: groupId, name: `${marker}-group`, inviteCode: groupId.slice(0, 8).toUpperCase() })
      const passkeyId = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.passkeys).values({
        id: passkeyId,
        name: `${marker}-passkey`,
        publicKey: "pk",
        userId: user,
        credentialID: crypto.randomUUID(),
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
      })
      const itemId = await insertItem(user, `${marker}-item`, `${marker}-memo`)
      const tagId = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.tags).values({ id: tagId, name: `${marker}-tag`, userId: user })
      const listId = crypto.randomUUID()
      await ctx.db
        .insert(ctx.schema.shoppingLists)
        .values({ id: listId, name: `${marker}-list`, location: `${marker}-loc`, userId: user })
      const listItemId = crypto.randomUUID()
      await ctx.db
        .insert(ctx.schema.listItems)
        .values({ id: listItemId, listId, name: `${marker}-li`, memo: `${marker}-limemo`, userId: user })
      const opId = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.syncOperations).values({
        id: opId,
        userId: user,
        entity: "item",
        entityId: itemId,
        operation: "create",
        payload: JSON.stringify({ name: `${marker}-payload` }),
      })
      // sync.push も通す（操作の記録・fieldModifiedAt に値が入らないこと）
      const pushed = crypto.randomUUID()
      await ctx.push.push(user, [
        {
          opId: crypto.randomUUID(),
          entityId: pushed,
          entity: "item",
          type: "create",
          clientTime: "2026-01-01T00:00:00.000Z",
          patch: { name: `${marker}-pushed`, memo: `${marker}-pushedmemo` },
        } as SyncPushOperation,
      ])

      const dumps: Array<[string, string]> = [
        ["users", user],
        ["groups", groupId],
        ["passkeys", passkeyId],
        ["items", itemId],
        ["items", pushed],
        ["tags", tagId],
        ["shopping_lists", listId],
        ["list_items", listItemId],
        ["sync_operations", opId],
      ]
      for (const [table, id] of dumps) {
        const text = JSON.stringify(await raw(table, id))
        expect(text, table).not.toContain(marker)
      }
      const logs = await ctx.raw`SELECT row_to_json(s)::text AS t FROM sync_operations s WHERE user_id = ${user}`
      for (const row of logs) expect(row.t).not.toContain(marker)
      // 暗号化する 11 列の値は、すべて暗号文の形
      expect((await raw("users", user)).name).toMatch(/^s1\.\d+\./)
      expect((await raw("passkeys", passkeyId)).name).toMatch(/^s1\.\d+\./)
      expect((await raw("groups", groupId)).name).toMatch(/^s1\.\d+\./)
      const i = await raw("items", itemId)
      expect([i.name, i.memo].every((v) => /^s1\.\d+\./.test(v ?? ""))).toBe(true)
      expect((await raw("tags", tagId)).name).toMatch(/^s1\.\d+\./)
      const l = await raw("shopping_lists", listId)
      expect([l.name, l.location].every((v) => /^s1\.\d+\./.test(v ?? ""))).toBe(true)
      const li = await raw("list_items", listItemId)
      expect([li.name, li.memo].every((v) => /^s1\.\d+\./.test(v ?? ""))).toBe(true)
      expect((await raw("sync_operations", opId)).payload).toMatch(/^s1\.\d+\./)
      await ctx.db.delete(ctx.schema.groups).where(ctx.drizzle.eq(ctx.schema.groups.id, groupId))
    })

    it("更新（update・push の update）でも新しい値は暗号文で保存される", async () => {
      const user = await newUser()
      const id = await insertItem(user, "元の名前", "元のメモ")
      await ctx.db
        .update(ctx.schema.items)
        .set({ name: "更新後の秘密", memo: "更新後のメモ" })
        .where(ctx.drizzle.eq(ctx.schema.items.id, id))
      const row = await raw("items", id)
      expect(JSON.stringify(row)).not.toContain("更新後")
      const pushed = crypto.randomUUID()
      await ctx.push.push(user, [
        { opId: crypto.randomUUID(), entityId: pushed, entity: "item", type: "create", clientTime: "2026-01-01T00:00:00.000Z", patch: { name: "a" } },
        {
          opId: crypto.randomUUID(),
          entityId: pushed,
          entity: "item",
          type: "update",
          clientTime: "2026-01-02T00:00:00.000Z",
          patch: { name: "プッシュで更新した秘密" },
          fieldTimes: { name: "2026-01-02T00:00:00.000Z" },
        } as SyncPushOperation,
      ])
      expect(JSON.stringify(await raw("items", pushed))).not.toContain("プッシュで更新")
      const logs = await ctx.raw`SELECT payload FROM sync_operations WHERE user_id = ${user}`
      expect(JSON.stringify(logs)).not.toContain("プッシュで更新")
      const read = await readItems(user)
      expect(read.map((i) => i.name).sort()).toEqual(["プッシュで更新した秘密", "更新後の秘密"].sort())
    })
  })

  describe("DB の値を書き換えられたとき", () => {
    it("暗号文を 1 文字書き換えると、一覧は EncryptedValueError で、応答に暗号文・平文を出さない", async () => {
      const user = await newUser()
      const id = await insertItem(user, "牛乳-秘密")
      const stored = (await raw("items", id)).name as string
      const tampered = flip(stored)
      await ctx.raw`UPDATE items SET name = ${tampered} WHERE id = ${id}`
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      let caught: unknown
      try {
        await readItems(user)
      } catch (e) {
        caught = e
      }
      const error = findError(caught, "EncryptedValueError")
      expect(error).toBeDefined()
      const text = JSON.stringify(caught, Object.getOwnPropertyNames(caught as object)) + log.mock.calls.flat().join(" ")
      expect(text).not.toContain(stored)
      expect(text).not.toContain(tampered)
      expect(text).not.toContain("牛乳-秘密")
    })

    it("items.name の暗号文を items.memo・tags.name にコピーすると、どちらも読めない（別の列の暗号文）", async () => {
      const user = await newUser()
      const id = await insertItem(user, "牛乳", "メモ")
      const nameCipher = (await raw("items", id)).name as string
      await ctx.raw`UPDATE items SET memo = ${nameCipher} WHERE id = ${id}`
      vi.spyOn(console, "error").mockImplementation(() => {})
      await expect(readItems(user)).rejects.toSatisfy(
        (e) => findError(e, "EncryptedValueError") !== undefined
      )
      const tagId = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.tags).values({ id: tagId, name: "食品", userId: user })
      await ctx.raw`UPDATE tags SET name = ${nameCipher} WHERE id = ${tagId}`
      await expect(ctx.tags.findMany({ userId: user })).rejects.toSatisfy(
        (e) => findError(e, "EncryptedValueError") !== undefined
      )
    })

    it("sync.pull でも、改ざんされた行があれば平文を返さずエラーになる（暗号文はそのまま返さない）", async () => {
      const user = await newUser()
      const id = await insertItem(user, "卵-秘密")
      const stored = (await raw("items", id)).name as string
      await ctx.raw`UPDATE items SET name = ${flip(stored)} WHERE id = ${id}`
      vi.spyOn(console, "error").mockImplementation(() => {})
      let result: unknown
      try {
        result = await ctx.pull.pull(user, undefined)
      } catch (e) {
        result = e
      }
      const text = result instanceof Error ? `${result.message}${JSON.stringify(result, Object.getOwnPropertyNames(result))}` : JSON.stringify(result)
      expect(result).toBeInstanceOf(Error)
      expect(text).not.toContain(stored)
      expect(text).not.toContain("卵-秘密")
    })

    it("sync.push の再送の判定で、記録の暗号文が壊れていても平文・暗号文を出さずエラーにする", async () => {
      const user = await newUser()
      const opId = crypto.randomUUID()
      const entityId = crypto.randomUUID()
      const create = {
        opId,
        entityId,
        entity: "item",
        type: "create",
        clientTime: "2026-01-01T00:00:00.000Z",
        patch: { name: "秘密-push" },
      } as SyncPushOperation
      await ctx.push.push(user, [create])
      const [{ payload }] = await ctx.raw<{ payload: string }[]>`SELECT payload FROM sync_operations WHERE id = ${opId}`
      await ctx.raw`UPDATE sync_operations SET payload = ${flip(payload)} WHERE id = ${opId}`
      vi.spyOn(console, "error").mockImplementation(() => {})
      let caught: unknown
      try {
        await ctx.push.push(user, [create])
      } catch (e) {
        caught = e
      }
      // 再送を「新しい操作」として二重に作らない（商品は 1 つのまま）
      const rows = await ctx.raw`SELECT id FROM items WHERE id = ${entityId}`
      expect(rows).toHaveLength(1)
      if (caught) {
        const text = JSON.stringify(caught, Object.getOwnPropertyNames(caught as object))
        expect(text).not.toContain(payload)
        expect(text).not.toContain("秘密-push")
      }
    })
  })

  describe("暗号文の形の入力", () => {
    it("他人の商品の暗号文（DB の値）を、名前として自分の商品に書いても、他人の平文には復号されない", async () => {
      const victim = await newUser()
      const attacker = await newUser()
      const victimItem = await insertItem(victim, "他人の秘密")
      const stolen = (await raw("items", victimItem)).name as string
      expect(stolen).toMatch(/^s1\./)
      // attacker が盗んだ暗号文を名前に入れる
      const mine = await insertItem(attacker, stolen, stolen)
      const stored = await raw("items", mine)
      expect(stored.name).not.toBe(stolen)
      expect(stored.memo).not.toBe(stolen)
      const [read] = await readItems(attacker)
      expect(read.name).toBe(stolen)
      expect(JSON.stringify(await ctx.pull.pull(attacker, undefined))).not.toContain("他人の秘密")
    })

    it("sync.push の patch に暗号文の形の名前を入れても、暗号化して保存され、pull で同じ文字列に戻る", async () => {
      const user = await newUser()
      const input = `s1.1.${"A".repeat(38)}`
      const id = crypto.randomUUID()
      const res = await ctx.push.push(user, [
        { opId: crypto.randomUUID(), entityId: id, entity: "item", type: "create", clientTime: "2026-01-01T00:00:00.000Z", patch: { name: input, memo: input } } as SyncPushOperation,
      ])
      expect(res.results[0]).toMatchObject({ status: "applied" })
      const stored = await raw("items", id)
      expect(stored.name).not.toBe(input)
      expect(stored.memo).not.toBe(input)
      expect(JSON.stringify(await ctx.pull.pull(user, undefined))).toContain(input)
      expect((await readItems(user)).map((i) => i.name)).toEqual([input])
    })

    it("グループ名・タグ名・パスキー名・リスト名・購入場所に暗号文の形を入れても、一覧が読める", async () => {
      const user = await newUser(`s1.1.${"B".repeat(38)}`)
      const input = `s1.2.${"C".repeat(38)}`
      const tagId = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.tags).values({ id: tagId, name: input, userId: user })
      const listId = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.shoppingLists).values({ id: listId, name: input, location: input, userId: user })
      expect((await ctx.tags.findMany({ userId: user })).map((t) => t.name)).toEqual([input])
      const page = JSON.stringify(await ctx.pull.pull(user, undefined))
      expect(page).toContain(input)
      const [u] = await ctx.db.select({ name: ctx.schema.users.name }).from(ctx.schema.users).where(ctx.drizzle.eq(ctx.schema.users.id, user))
      expect(u.name).toBe(`s1.1.${"B".repeat(38)}`)
    })
  })

  describe("鍵の誤設定で何も書かれない", () => {
    const cases: Array<[string, Record<string, string>]> = [
      ["有効な版が鍵にない", { FIELD_ENCRYPTION_ACTIVE_KEY: "5" }],
      ["鍵が 16 バイト", { FIELD_ENCRYPTION_KEYS: `1:${Buffer.alloc(16).toString("base64")}` }],
    ]
    it.each(cases)("%s: sync.push・タグ・リスト・ユーザーの書き込みが失敗し、行も記録も残らない", async (_label, env) => {
      const user = await newUser()
      Object.assign(process.env, env)
      const itemId = crypto.randomUUID()
      const tagId = crypto.randomUUID()
      const listId = crypto.randomUUID()
      const settled = await Promise.allSettled([
        ctx.push.push(user, [
          { opId: crypto.randomUUID(), entityId: itemId, entity: "item", type: "create", clientTime: "2026-01-01T00:00:00.000Z", patch: { name: "平文で残さない" } } as SyncPushOperation,
        ]),
        ctx.db.insert(ctx.schema.tags).values({ id: tagId, name: "平文で残さない", userId: user }),
        ctx.db.insert(ctx.schema.shoppingLists).values({ id: listId, name: "平文で残さない", userId: user }),
        ctx.db.update(ctx.schema.users).set({ name: "平文で残さない" }).where(ctx.drizzle.eq(ctx.schema.users.id, user)),
      ])
      restoreEnv()
      // push は操作ごとの結果として失敗を返すか、例外にする。どちらでも「平文の行」は残らない
      for (const s of settled.slice(1)) expect(s.status).toBe("rejected")
      expect(await ctx.raw`SELECT id FROM items WHERE id = ${itemId}`).toHaveLength(0)
      expect(await ctx.raw`SELECT id FROM tags WHERE id = ${tagId}`).toHaveLength(0)
      expect(await ctx.raw`SELECT id FROM shopping_lists WHERE id = ${listId}`).toHaveLength(0)
      expect(await ctx.raw`SELECT id FROM sync_operations WHERE user_id = ${user}`).toHaveLength(0)
      const [u] = await ctx.raw<{ name: string | null }[]>`SELECT name FROM users WHERE id = ${user}`
      expect(u.name).toBeNull()
      expect(await ctx.raw`SELECT 1 FROM items WHERE name LIKE '%平文で残さない%'`).toHaveLength(0)
    })

    it("鍵の設定のエラーに、書こうとした値と鍵が入らない（sync.push 経由）", async () => {
      const user = await newUser()
      Object.assign(process.env, { FIELD_ENCRYPTION_ACTIVE_KEY: "5" })
      let caught: unknown
      let result: unknown
      try {
        result = await ctx.push.push(user, [
          { opId: crypto.randomUUID(), entityId: crypto.randomUUID(), entity: "item", type: "create", clientTime: "2026-01-01T00:00:00.000Z", patch: { name: "秘密-誤設定" } } as SyncPushOperation,
        ])
      } catch (e) {
        caught = e
      }
      const key = (savedEnv.FIELD_ENCRYPTION_KEYS ?? "").split(":")[1]
      const text = JSON.stringify(caught ?? result, caught ? Object.getOwnPropertyNames(caught as object) : undefined) ?? ""
      expect(text).not.toContain(key)
      expect(text).not.toContain("秘密-誤設定")
    })
  })

  describe("名前で比べる処理", () => {
    it("sync.push（版 1）の候補の照合は完全一致（前後の空白・大文字小文字・Unicode の正規化違いは別の名前）", async () => {
      const user = await newUser()
      const exact = await insertItem(user, "Café")
      await insertItem(user, "Cafe\u0301")
      await insertItem(user, "Café ")
      await insertItem(user, "café")
      const found = await ctx.scope.findScopedCandidatesByNames(ctx.db, { userId: user, groupId: null }, ["Café", "none"])
      expect(found.map((f) => f.id)).toEqual([exact])
    })

    it("ほかのユーザーの同名の商品は候補にしない", async () => {
      const a = await newUser()
      const b = await newUser()
      const mine = await insertItem(a, "牛乳")
      await insertItem(b, "牛乳")
      const found = await ctx.scope.findScopedCandidatesByNames(ctx.db, { userId: a, groupId: null }, ["牛乳"])
      expect(found.map((f) => f.id)).toEqual([mine])
    })
  })

  describe("ゲストデータのマージ", () => {
    const empty = { tags: [], items: [], lists: [], listItems: [], history: [] }

    it("ほかのユーザーのタグと ID が重なって付け替えたタグも、同じ名前の後のタグはそれにまとまる", async () => {
      const owner = await newUser()
      const user = await newUser()
      const foreignId = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.tags).values({ id: foreignId, name: "他人の食品", userId: owner })
      const second = crypto.randomUUID()
      const itemId = crypto.randomUUID()
      const now = new Date()
      const result = await ctx.merge.merge(user, {
        ...empty,
        tags: [
          { id: foreignId, name: "食品", createdAt: now },
          { id: second, name: "食品", createdAt: now },
        ],
        items: [{ id: itemId, name: "牛乳", quantity: 1, tagIds: [second], createdAt: now }],
      })
      expect(result.failedCount).toBe(0)
      const mine = await ctx.raw<{ id: string }[]>`SELECT id FROM tags WHERE user_id = ${user}`
      expect(mine).toHaveLength(1)
      expect(mine[0].id).not.toBe(foreignId)
      const links = await ctx.raw<{ tag_id: string }[]>`SELECT tag_id FROM item_tags WHERE item_id = ${itemId}`
      expect(links.map((l) => l.tag_id)).toEqual([mine[0].id])
      // 他人のタグは変わらない
      const [theirs] = await ctx.raw<{ user_id: string }[]>`SELECT user_id FROM tags WHERE id = ${foreignId}`
      expect(theirs.user_id).toBe(owner)
    })

    it("ゲストの同じ名前のタグ 2 つは、既存のタグがなくても、サーバーで 1 つになりどちらの商品も同じタグに付く", async () => {
      const user = await newUser()
      const now = new Date()
      const a = crypto.randomUUID()
      const b = crypto.randomUUID()
      const item1 = crypto.randomUUID()
      const item2 = crypto.randomUUID()
      const result = await ctx.merge.merge(user, {
        ...empty,
        tags: [
          { id: a, name: "食品", createdAt: now },
          { id: b, name: "食品", createdAt: now },
        ],
        items: [
          { id: item1, name: "牛乳", quantity: 1, tagIds: [a], createdAt: now },
          { id: item2, name: "卵", quantity: 1, tagIds: [b], createdAt: now },
        ],
      })
      expect(result.failedCount).toBe(0)
      expect((await ctx.raw`SELECT id FROM tags WHERE user_id = ${user}`).map((r) => r.id)).toEqual([a])
      const links = await ctx.raw<{ tag_id: string }[]>`SELECT tag_id FROM item_tags WHERE item_id IN ${ctx.raw([item1, item2])}`
      expect(links.map((l) => l.tag_id)).toEqual([a, a])
    })

    it("ほかのユーザーの同名のタグ・自分の削除済みのタグには、まとめない", async () => {
      const other = await newUser()
      const user = await newUser()
      await ctx.db.insert(ctx.schema.tags).values({ id: crypto.randomUUID(), name: "食品", userId: other })
      const deletedId = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.tags).values({ id: deletedId, name: "食品", userId: user })
      await ctx.raw`UPDATE tags SET deleted_at = now() WHERE id = ${deletedId}`
      const guest = crypto.randomUUID()
      const result = await ctx.merge.merge(user, { ...empty, tags: [{ id: guest, name: "食品", createdAt: new Date() }] })
      expect(result.failedCount).toBe(0)
      const live = await ctx.raw<{ id: string }[]>`SELECT id FROM tags WHERE user_id = ${user} AND deleted_at IS NULL`
      expect(live.map((r) => r.id)).toEqual([guest])
    })

    it("同じマージをもう一度送っても（分割送信の再試行）、タグが二重にならない", async () => {
      const user = await newUser()
      const t = { id: crypto.randomUUID(), name: "日用品", createdAt: new Date() }
      await ctx.merge.merge(user, { ...empty, tags: [t] })
      const again = await ctx.merge.merge(user, { ...empty, tags: [t, { ...t, id: crypto.randomUUID() }] })
      expect(again.failedCount).toBe(0)
      const rows = await ctx.raw`SELECT id FROM tags WHERE user_id = ${user}`
      expect(rows).toHaveLength(1)
    })
  })
})
