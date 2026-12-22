import { randomUUID } from "node:crypto"
import { and, eq, isNull } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { e2eeKeySets, e2eeKeyWraps, passkeys } from "@/infrastructure/db/drizzle/schema"
import type {
  KeySet,
  KeySetRepository,
  KeyWrapSlot,
  LockedKeySet,
  NewKeyWrap,
  StoredKeyWrap,
} from "../domain/repositories/KeySetRepository"

type Db = PostgresJsDatabase<typeof schema>
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0]

const keySetColumns = {
  generation: e2eeKeySets.generation,
  authKeyHash: e2eeKeySets.authKeyHash,
  createdAt: e2eeKeySets.createdAt,
  encryptionStartedAt: e2eeKeySets.encryptionStartedAt,
  migratedAt: e2eeKeySets.migratedAt,
  resetRequestedAt: e2eeKeySets.resetRequestedAt,
  resetExecuteAfter: e2eeKeySets.resetExecuteAfter,
  resetCancelledAt: e2eeKeySets.resetCancelledAt,
}

/**
 * 利用者の鍵の組の行をロックして読む（行がなければ null）。利用者の状態で受け付けを決める処理は、
 * どれも同じトランザクションの最初にこれを呼び、同じ利用者の要求を順に当てる（design.md の D1）
 */
export async function lockKeySet(tx: Tx, userId: string): Promise<KeySet | null> {
  const [row] = await tx.select(keySetColumns).from(e2eeKeySets).where(eq(e2eeKeySets.userId, userId)).for("update")
  return row ?? null
}

async function selectActiveWraps(tx: Tx, userId: string): Promise<StoredKeyWrap[]> {
  const rows = await tx
    .select({
      id: e2eeKeyWraps.id,
      kind: e2eeKeyWraps.kind,
      ref: e2eeKeyWraps.ref,
      target: e2eeKeyWraps.target,
      targetVersion: e2eeKeyWraps.targetVersion,
      wrapped: e2eeKeyWraps.wrapped,
      createdAt: e2eeKeyWraps.createdAt,
    })
    .from(e2eeKeyWraps)
    .where(and(eq(e2eeKeyWraps.userId, userId), isNull(e2eeKeyWraps.deletedAt)))
    .orderBy(e2eeKeyWraps.createdAt, e2eeKeyWraps.id)
  return rows as StoredKeyWrap[]
}

/** 本人の、消していない包みを論理削除する。パスキーの削除（passkeyHooks）でも、同じトランザクションの中で使う */
export async function softDeleteWraps(
  tx: Tx,
  userId: string,
  { kind, ref }: Pick<KeyWrapSlot, "kind" | "ref">,
  now: Date
): Promise<number> {
  const rows = await tx
    .update(e2eeKeyWraps)
    .set({ deletedAt: now })
    .where(
      and(
        eq(e2eeKeyWraps.userId, userId),
        eq(e2eeKeyWraps.kind, kind),
        eq(e2eeKeyWraps.ref, ref),
        isNull(e2eeKeyWraps.deletedAt)
      )
    )
    .returning({ id: e2eeKeyWraps.id })
  return rows.length
}

class LockedDrizzleKeySet implements LockedKeySet {
  constructor(
    private readonly tx: Tx,
    private readonly userId: string,
    readonly keySet: KeySet | null
  ) {}

  activeWraps(): Promise<StoredKeyWrap[]> {
    return selectActiveWraps(this.tx, this.userId)
  }

  async activate(authKeyHash: string, now: Date): Promise<void> {
    await this.tx
      .update(e2eeKeySets)
      .set({ authKeyHash, createdAt: now })
      .where(eq(e2eeKeySets.userId, this.userId))
  }

  async insertWrap(wrap: NewKeyWrap): Promise<boolean> {
    const rows = await this.tx
      .insert(e2eeKeyWraps)
      .values({ id: randomUUID(), userId: this.userId, ...wrap })
      .onConflictDoNothing()
      .returning({ id: e2eeKeyWraps.id })
    return rows.length > 0
  }

  softDeleteWraps(slot: Pick<KeyWrapSlot, "kind" | "ref">, now: Date): Promise<number> {
    return softDeleteWraps(this.tx, this.userId, slot, now)
  }

  async holdOwnPasskey(credentialId: string): Promise<boolean> {
    const rows = await this.tx
      .select({ id: passkeys.id })
      .from(passkeys)
      .where(and(eq(passkeys.credentialID, credentialId), eq(passkeys.userId, this.userId)))
      .for("key share")
    return rows.length > 0
  }

  async startEncryption(now: Date): Promise<void> {
    await this.tx.update(e2eeKeySets).set({ encryptionStartedAt: now }).where(eq(e2eeKeySets.userId, this.userId))
  }
}

export class DrizzleKeySetRepository implements KeySetRepository {
  constructor(private readonly db: Db) {}

  async find(userId: string): Promise<{ keySet: KeySet; wraps: StoredKeyWrap[] } | null> {
    // 鍵の組と包みを別々の時点で読むと、間に作り直しが入ったときに合わない組を返すので、同じスナップショットで読む
    return this.db.transaction(
      async (tx) => {
        const [keySet] = await tx.select(keySetColumns).from(e2eeKeySets).where(eq(e2eeKeySets.userId, userId))
        return keySet ? { keySet, wraps: await selectActiveWraps(tx, userId) } : null
      },
      { isolationLevel: "repeatable read", accessMode: "read only" }
    )
  }

  async withLock<T>(
    userId: string,
    { create }: { create: boolean },
    work: (locked: LockedKeySet) => Promise<T>
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      // 同時に来た 2 つ目は、1 つ目のトランザクションが終わるまでここで待つ
      if (create) await tx.insert(e2eeKeySets).values({ userId }).onConflictDoNothing()
      return work(new LockedDrizzleKeySet(tx, userId, await lockKeySet(tx, userId)))
    })
  }
}
