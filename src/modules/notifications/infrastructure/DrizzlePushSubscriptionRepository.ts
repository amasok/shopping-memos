import { and, desc, eq, gt, inArray, ne, sql } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { authSessions, pushSubscriptions } from "@/infrastructure/db/drizzle/schema"
import { rawEncryptedValue, readEncryptedValue } from "@/infrastructure/db/drizzle/encryptedText"
import type { Env } from "@/infrastructure/env/deployment"
import type { PushKeys } from "./webPush"

type Db = Pick<PostgresJsDatabase<typeof schema>, "select" | "delete" | "transaction">

/** 1 人が、同じ環境の中で登録できる端末の数。超えたら古いものから消す */
export const MAX_PUSH_DEVICES = 10

/** 登録と送信で同じ値を使う（VERCEL_ENV。なければ local） */
export function currentPushEnvironment(env: Env = process.env): string {
  return env.VERCEL_ENV || "local"
}

export interface PushRegistration extends PushKeys {
  /** parsePushEndpoint を通した URL */
  endpoint: string
}

export interface PushTarget {
  id: string
  userId: string
  /** 送り先と鍵を復号する。読めなければ例外（1 件が読めなくても、ほかの端末には送れるように、使うときに 1 件ずつ読む） */
  read(): PushRegistration
}

/** プッシュの送り先の読み書き（#376 の design D6） */
export class DrizzlePushSubscriptionRepository {
  constructor(private readonly db: Db) {}

  /**
   * 端末を、今のセッションに結び付けて登録する。同じ送り先の行があれば（前の利用者の分も）付け替える。
   * セッションがもうなければ、何もせず false
   */
  async register(
    { userId, sessionId }: { userId: string; sessionId: string },
    registration: PushRegistration,
    { endpointHash, environment, now }: { endpointHash: string; environment: string; now: Date }
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // 登録の途中でログアウトしても外部キー違反にならないよう、セッションの行を先に押さえる
      const [session] = await tx
        .select({ id: authSessions.id })
        .from(authSessions)
        .where(and(eq(authSessions.id, sessionId), eq(authSessions.userId, userId)))
        .for("key share")
      if (!session) return false
      // 同じ人の同時の登録で、上限を超えないようにする
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`push-limit:${userId}`}, 0))`)

      const values = { ...registration, sessionId, environment, registeredAt: now }
      await tx
        .insert(pushSubscriptions)
        .values({ id: crypto.randomUUID(), endpointHash, ...values })
        .onConflictDoUpdate({ target: pushSubscriptions.endpointHash, set: values })

      const surplus = await tx
        .select({ id: pushSubscriptions.id })
        .from(pushSubscriptions)
        .innerJoin(authSessions, eq(authSessions.id, pushSubscriptions.sessionId))
        .where(
          and(
            eq(authSessions.userId, userId),
            eq(pushSubscriptions.environment, environment),
            ne(pushSubscriptions.endpointHash, endpointHash)
          )
        )
        .orderBy(desc(pushSubscriptions.registeredAt), desc(pushSubscriptions.id))
        .offset(MAX_PUSH_DEVICES - 1)
      if (surplus.length > 0) {
        await tx.delete(pushSubscriptions).where(
          inArray(
            pushSubscriptions.id,
            surplus.map(({ id }) => id)
          )
        )
      }
      return true
    })
  }

  /** その送り先の登録を、だれのものでも消す。送り先は推測できない値で、知っているのはその端末だけ */
  async release(endpointHash: string): Promise<void> {
    await this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpointHash, endpointHash))
  }

  async deleteById(id: string): Promise<void> {
    await this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, id))
  }

  /** 今の環境で登録され、セッションの期限が切れていない端末。1 人 MAX_PUSH_DEVICES 件まで、新しい順 */
  async listTargets(userIds: readonly string[], environment: string, now: Date): Promise<PushTarget[]> {
    if (userIds.length === 0) return []
    const rows = await this.db
      .select({
        id: pushSubscriptions.id,
        userId: authSessions.userId,
        endpoint: rawEncryptedValue(pushSubscriptions.endpoint),
        p256dh: rawEncryptedValue(pushSubscriptions.p256dh),
        auth: rawEncryptedValue(pushSubscriptions.auth),
      })
      .from(pushSubscriptions)
      .innerJoin(authSessions, eq(authSessions.id, pushSubscriptions.sessionId))
      .where(
        and(
          inArray(authSessions.userId, [...userIds]),
          eq(pushSubscriptions.environment, environment),
          gt(authSessions.expiresAt, now)
        )
      )
      .orderBy(desc(pushSubscriptions.registeredAt), desc(pushSubscriptions.id))
      .limit(userIds.length * MAX_PUSH_DEVICES)

    const counts = new Map<string, number>()
    return rows
      .filter(({ userId }) => {
        const count = (counts.get(userId) ?? 0) + 1
        counts.set(userId, count)
        return count <= MAX_PUSH_DEVICES
      })
      .map((row) => ({
        id: row.id,
        userId: row.userId,
        read: () => ({
          endpoint: readEncryptedValue(pushSubscriptions.endpoint, row.endpoint ?? ""),
          p256dh: readEncryptedValue(pushSubscriptions.p256dh, row.p256dh ?? ""),
          auth: readEncryptedValue(pushSubscriptions.auth, row.auth ?? ""),
        }),
      }))
  }
}
