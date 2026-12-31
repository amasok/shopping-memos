import { eq, inArray } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import * as schema from "@/infrastructure/db/drizzle/schema"
import { withEmailHash } from "./userRows"

/** E2EE（#299）の実 DB のテストで使う、利用者・グループ・値の用意 */

/** 形の正しい `e1.` の値（中身は解けない） */
export function e1(version = 1, bytes = 40): string {
  return `e1.p${version}.${Buffer.alloc(bytes, 7).toString("base64url")}`
}

/** 形の正しい、グループの鍵の `e1.g` の値（#300。中身は解けない） */
export function e1g(keyId = "AAAAAAAAAAAAAAA1", bytes = 40): string {
  return `e1.g${keyId}.${Buffer.alloc(bytes, 7).toString("base64url")}`
}

/** fixture.group で作ったグループの、今の鍵の ID */
export function groupKeyIdOf(groupId: string): string {
  return groupId.replaceAll("-", "").slice(0, 16)
}

/** fixture.group で作ったグループの、今の鍵の値（中身は解けない） */
export function groupE1(groupId: string): string {
  return e1g(groupKeyIdOf(groupId))
}

/**
 * 1 つのスナップショットのトランザクションの中で work を流し、最後に捨てる。表の全体を数える・消す処理を、
 * 同じファイルのほかのテストの行に触れずに確かめるため
 */
export async function rolledBack(db: DrizzleDB, work: (tx: DrizzleDB) => Promise<void>): Promise<void> {
  const rollback = new Error("rollback")
  await db
    .transaction(
      async (tx) => {
        await work(tx as unknown as DrizzleDB)
        throw rollback
      },
      { isolationLevel: "repeatable read" }
    )
    .catch((error: unknown) => {
      if (error !== rollback) throw error
    })
}

/** 鍵の組の状態（design-migration.md の「利用者ごとの状態」） */
export const KEY_STATES = {
  noKeys: null,
  ready: {},
  encrypting: { encryptionStartedAt: new Date("2026-01-01T00:00:00Z") },
  migrated: {
    encryptionStartedAt: new Date("2026-01-01T00:00:00Z"),
    migratedAt: new Date("2026-01-02T00:00:00Z"),
  },
} as const

export type KeyState = keyof typeof KEY_STATES

export function createE2eeFixture(db: DrizzleDB) {
  const userIds: string[] = []
  const groupIds: string[] = []

  /** 前の版が作った平文のグループ。今は作れないので、DB に直接入れる（#438）。1 人目がオーナー */
  async function plainGroup(...members: string[]): Promise<string> {
    const id = crypto.randomUUID()
    groupIds.push(id)
    await db.insert(schema.groups).values({ id, name: "家族" })
    await db
      .insert(schema.groupMembers)
      .values(members.map((userId, i) => ({ id: crypto.randomUUID(), groupId: id, userId, role: i ? "member" : "owner" })))
    return id
  }

  /** 暗号化したグループ。全員が鍵を持つ（鍵と包みの中身は使えない。使うなら createEncryptedGroups）。1 人目がオーナー */
  async function group(...members: string[]): Promise<string> {
    const id = await plainGroup(...members)
    const [keyId, now] = [groupKeyIdOf(id), new Date()]
    await db.insert(schema.e2eeGroupKeys).values({ id: keyId, groupId: id, version: 1, accessHash: "x" })
    await db
      .insert(schema.e2eeGroupKeyWraps)
      .values(members.map((userId) => ({ keyId, userId, selfWrapped: "w1.x", memberProof: "x" })))
    await db
      .update(schema.groups)
      .set({ name: groupE1(id), currentKeyId: keyId, encryptionStartedAt: now, migratedAt: now })
      .where(eq(schema.groups.id, id))
    return id
  }

  return {
    async user(state: KeyState = "noKeys", generation = 1): Promise<string> {
      const id = crypto.randomUUID()
      userIds.push(id)
      await db.insert(schema.users).values(withEmailHash({ id, email: `${id}@example.com` }))
      const keys = KEY_STATES[state]
      if (keys) await db.insert(schema.e2eeKeySets).values({ userId: id, generation, authKeyHash: "h", ...keys })
      return id
    },
    /** この部品を通さずに作るグループも、cleanup で消す */
    trackGroup(id: string): void {
      groupIds.push(id)
    },
    plainGroup,
    group,
    /** 1 つのスコープに、商品・タグ・リスト・リストの商品を 1 件ずつ作る。updated_at は昔の時刻 */
    async rows(userId: string, groupId: string | null, name: string) {
      const old = new Date("2026-01-01T00:00:00Z")
      const base = { name, userId, groupId, updatedAt: old, fieldModifiedAt: { name: "2026-01-01T00:00:00.000Z" } }
      const ids = { item: crypto.randomUUID(), tag: crypto.randomUUID(), list: crypto.randomUUID(), listItem: crypto.randomUUID() }
      await db.insert(schema.items).values({ ...base, id: ids.item, memo: name })
      await db.insert(schema.tags).values({ ...base, id: ids.tag })
      await db.insert(schema.itemTags).values({ itemId: ids.item, tagId: ids.tag })
      await db.insert(schema.shoppingLists).values({ ...base, id: ids.list })
      await db.insert(schema.listItems).values({ ...base, id: ids.listItem, listId: ids.list })
      return ids
    },
    async cleanup() {
      if (userIds.length) {
        await db.delete(schema.syncOperations).where(inArray(schema.syncOperations.userId, userIds))
        await db.delete(schema.users).where(inArray(schema.users.id, userIds))
      }
      if (groupIds.length) {
        await db.delete(schema.groups).where(inArray(schema.groups.id, groupIds))
        await db.delete(schema.e2eeGroupKeys).where(inArray(schema.e2eeGroupKeys.groupId, groupIds))
      }
    },
  }
}
