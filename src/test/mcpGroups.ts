import { and, eq, inArray } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import * as schema from "@/infrastructure/db/drizzle/schema"
import { generateGroupKey, wrapForSelf, wrapPreviousKey, type GroupKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import type { createE2eeFixture } from "./e2eeDb"
import { groupValue } from "./groupKeyDevice"
import { prepareMcpToken } from "./mcpToken"

const DAY = 24 * 60 * 60 * 1000

/** エージェントをつないだ人 */
export interface McpMember {
  userId: string
  valueKey: ValueKey
  tokenId: string
  token: string
}

export const e2eeCell = (table: E2eeCell["table"], rowId: string, column = "name") => ({ table, column, rowId }) as E2eeCell

/** エージェントが使えるグループ（#428）の実 DB のテストで使う行。fixture の cleanup の前に、ここの cleanup を呼ぶ */
export function createMcpGroups(db: DrizzleDB, fixture: ReturnType<typeof createE2eeFixture>) {
  const groupIds: string[] = []

  /** 鍵を置いて、今の鍵にする。holders は自分の鍵で包んだ人、received は公開鍵で包まれて届いただけの人 */
  async function putKey(key: GroupKey, previous: GroupKey | null, holders: McpMember[], received: McpMember[] = []) {
    await db.insert(schema.e2eeGroupKeys).values({
      id: key.keyId,
      groupId: key.groupId,
      version: key.version,
      previousWrapped: previous && (await wrapPreviousKey(key, previous)),
      accessHash: "x",
    })
    for (const { userId, valueKey } of holders) {
      const selfWrapped = await wrapForSelf(valueKey.key, userId, key)
      await db.insert(schema.e2eeGroupKeyWraps).values({ keyId: key.keyId, userId, selfWrapped, memberProof: "x" })
    }
    for (const { userId } of received) {
      await db.insert(schema.e2eeGroupKeyWraps).values({ keyId: key.keyId, userId, sealed: "g1.x", memberProof: "x" })
    }
    await db.update(schema.groups).set({ currentKeyId: key.keyId }).where(eq(schema.groups.id, key.groupId))
  }

  return {
    putKey,

    /** 移行の済んだ人と、使えるトークン */
    async member(scopes: string[]): Promise<McpMember> {
      const userId = await fixture.user("migrated")
      const { id, proofHash, wrappedDataKey, valueKey, token } = await prepareMcpToken(userId)
      await db.insert(schema.mcpTokens).values({
        id,
        userId,
        name: "Muse",
        proofHash,
        wrappedDataKey,
        keyGeneration: 1,
        scopes,
        environment: "local",
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + DAY),
      })
      return { userId, valueKey, tokenId: id, token }
    },

    /** 全員が許可した、使えるグループ。1 人目がオーナー。「削除も許す」はオフ */
    async usableGroup(name: string, ...members: McpMember[]) {
      const groupId = await fixture.plainGroup(...members.map(({ userId }) => userId))
      groupIds.push(groupId)
      const key = generateGroupKey(groupId, 1)
      const now = new Date()
      await db
        .update(schema.groups)
        .set({
          name: await groupValue(key, e2eeCell("groups", groupId), name),
          encryptionStartedAt: now,
          migratedAt: now,
          agentsRequestedAt: now,
        })
        .where(eq(schema.groups.id, groupId))
      await db.update(schema.groupMembers).set({ agentsAllowedAt: now }).where(eq(schema.groupMembers.groupId, groupId))
      await putKey(key, null, members)
      return { groupId, key }
    },

    async addItem(author: McpMember, key: GroupKey, name: string, values: Partial<typeof schema.items.$inferInsert> = {}) {
      const id = crypto.randomUUID()
      await db.insert(schema.items).values({
        id,
        userId: author.userId,
        groupId: key.groupId,
        name: await groupValue(key, e2eeCell("items", id), name),
        ...values,
      })
      return id
    },

    /** グループのメンバーの行の条件 */
    memberRow: (groupId: string, { userId }: McpMember) =>
      and(eq(schema.groupMembers.groupId, groupId), eq(schema.groupMembers.userId, userId)),

    async cleanup() {
      if (groupIds.length > 0) await db.delete(schema.e2eeGroupKeys).where(inArray(schema.e2eeGroupKeys.groupId, groupIds))
    },
  }
}
