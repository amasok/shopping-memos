import { and, count, desc, eq, gt, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { e2eeKeySets, mcpTokens } from "@/infrastructure/db/drizzle/schema"
import { rawEncryptedValue, readEncryptedValue } from "@/infrastructure/db/drizzle/encryptedText"
import { DuplicateIdError } from "@/infrastructure/db/errors"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { KeySet } from "@/modules/e2ee/domain/repositories/KeySetRepository"
import { lockKeySet } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import { runWithNotices, type NoticeWriter } from "@/modules/notifications/infrastructure/runWithNotices"
import type {
  LockedMcpTokens,
  McpTokenRecord,
  McpTokenRepository,
  McpTokenSummary,
  NewMcpToken,
} from "../domain/repositories/McpTokenRepository"
import { EXPIRED_MCP_TOKEN_RETENTION_MS } from "../domain/token"

type Db = PostgresJsDatabase<typeof schema>

function readName(raw: string | null): string | null {
  if (raw === null) return null
  try {
    return readEncryptedValue(mcpTokens.name, raw)
  } catch {
    return null
  }
}

class LockedDrizzleMcpTokens implements LockedMcpTokens {
  constructor(
    private readonly tx: DbTransaction,
    private readonly userId: string,
    private readonly environment: string,
    readonly keySet: KeySet | null,
    private readonly notices: NoticeWriter
  ) {}

  async countUsable(now: Date): Promise<number> {
    const [{ usable }] = await this.tx
      .select({ usable: count() })
      .from(mcpTokens)
      .where(
        and(
          eq(mcpTokens.userId, this.userId),
          eq(mcpTokens.environment, this.environment),
          gt(mcpTokens.expiresAt, now)
        )
      )
    return usable
  }

  async insert(token: NewMcpToken): Promise<void> {
    // お知らせは users の行を押さえるので、ほかの行より先に入れる（runWithNotices の決まり）
    await this.notices.add([this.userId], { kind: "mcp_token_created" }, token.createdAt)
    const inserted = await this.tx
      .insert(mcpTokens)
      .values({ ...token, scopes: [...token.scopes], userId: this.userId, environment: this.environment })
      .onConflictDoNothing()
      .returning({ id: mcpTokens.id })
    if (inserted.length === 0) throw new DuplicateIdError("トークン")
  }
}

/** 外部のエージェントのトークンの表（#304） */
export class DrizzleMcpTokenRepository implements McpTokenRepository {
  constructor(
    private readonly db: Db,
    private readonly environment: string
  ) {}

  private owned(userId: string, tokenId?: string): SQL | undefined {
    return and(
      eq(mcpTokens.userId, userId),
      eq(mcpTokens.environment, this.environment),
      tokenId === undefined ? undefined : eq(mcpTokens.id, tokenId)
    )
  }

  async list(userId: string): Promise<McpTokenSummary[]> {
    const rows = await this.db
      .select({
        id: mcpTokens.id,
        name: rawEncryptedValue(mcpTokens.name),
        scopes: mcpTokens.scopes,
        createdAt: mcpTokens.createdAt,
        expiresAt: mcpTokens.expiresAt,
        lastUsedAt: mcpTokens.lastUsedAt,
      })
      .from(mcpTokens)
      .where(this.owned(userId))
      .orderBy(desc(mcpTokens.createdAt), desc(mcpTokens.id))
    return rows.map((row) => ({ ...row, name: readName(row.name) }))
  }

  withLock<T>(userId: string, work: (locked: LockedMcpTokens) => Promise<T>): Promise<T> {
    return runWithNotices(this.db, async (tx, notices) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
      // 同時の発行と、鍵の作り直しを、ここで順に並ばせる
      const keySet = await lockKeySet(tx, userId)
      return work(new LockedDrizzleMcpTokens(tx, userId, this.environment, keySet, notices))
    })
  }

  revoke(userId: string, now: Date, tokenId?: string): Promise<void> {
    return runWithNotices(this.db, async (tx, notices) => {
      const [found] = await tx.select({ id: mcpTokens.id }).from(mcpTokens).where(this.owned(userId, tokenId)).limit(1)
      if (!found) return
      await notices.add([userId], { kind: "mcp_token_revoked" }, now)
      await tx.delete(mcpTokens).where(this.owned(userId, tokenId))
    })
  }

  async find(tokenId: string): Promise<McpTokenRecord | null> {
    const [row] = await this.db
      .select({
        id: mcpTokens.id,
        userId: mcpTokens.userId,
        proofHash: mcpTokens.proofHash,
        sealedWrap: rawEncryptedValue(mcpTokens.wrappedDataKey),
        keyGeneration: mcpTokens.keyGeneration,
        scopes: mcpTokens.scopes,
        environment: mcpTokens.environment,
        expiresAt: mcpTokens.expiresAt,
        lastUsedAt: mcpTokens.lastUsedAt,
        keySet: {
          generation: e2eeKeySets.generation,
          authKeyHash: e2eeKeySets.authKeyHash,
          encryptionStartedAt: e2eeKeySets.encryptionStartedAt,
        },
      })
      .from(mcpTokens)
      .leftJoin(e2eeKeySets, eq(e2eeKeySets.userId, mcpTokens.userId))
      .where(eq(mcpTokens.id, tokenId))
    return row ?? null
  }

  openWrap(sealedWrap: string): string {
    return readEncryptedValue(mcpTokens.wrappedDataKey, sealedWrap)
  }

  async touch(tokenId: string, now: Date, staleBefore: Date): Promise<void> {
    await this.db
      .update(mcpTokens)
      .set({ lastUsedAt: now })
      .where(and(eq(mcpTokens.id, tokenId), or(isNull(mcpTokens.lastUsedAt), lt(mcpTokens.lastUsedAt, staleBefore))))
  }
}

// 日ごとの掃除。どの環境のものも対象にし、取り消しや退会が押さえている行は、待たずに飛ばす（次の日にまた試す）
const unlocked = (condition: SQL | undefined) =>
  sql`${mcpTokens.id} IN (SELECT ${mcpTokens.id} FROM ${mcpTokens} WHERE ${condition} FOR UPDATE SKIP LOCKED)`

/** 期限の切れたトークンの包みを消す。行は、一覧に「期限切れ」と出すために残す */
export async function clearExpiredMcpWraps(db: Pick<Db, "update">, now: Date): Promise<void> {
  await db
    .update(mcpTokens)
    .set({ wrappedDataKey: null })
    .where(unlocked(and(lt(mcpTokens.expiresAt, now), isNotNull(mcpTokens.wrappedDataKey))))
}

/** 期限から 30 日たった行を消す */
export async function purgeExpiredMcpTokens(db: Pick<Db, "delete">, now: Date): Promise<void> {
  await db
    .delete(mcpTokens)
    .where(unlocked(lt(mcpTokens.expiresAt, new Date(now.getTime() - EXPIRED_MCP_TOKEN_RETENTION_MS))))
}
