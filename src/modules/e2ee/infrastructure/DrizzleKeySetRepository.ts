import { randomUUID } from "node:crypto"
import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import {
  e2eeGroupKeyWraps,
  e2eeIdentityKeys,
  e2eeKeySets,
  e2eeKeyWraps,
  groupJoinRequests,
  mcpTokens,
  passkeys,
  syncOperations,
  users,
} from "@/infrastructure/db/drizzle/schema"
import { DepartedUserError } from "@/infrastructure/db/errors"
import { SYNC_WRITE_LIMITS, withinSyncWriteWindow, type SyncWriteLimits } from "@/infrastructure/db/syncWriteWindow"
import { runWithNotices, type NoticeWriter } from "@/modules/notifications/infrastructure/runWithNotices"
import type {
  KeyNoticeKind,
  KeySet,
  KeySetRepository,
  KeyWrapSlot,
  LockOptions,
  LockedKeySet,
  NewKeyWrap,
  PlaintextRow,
  ReencryptedRow,
  StoredKeyWrap,
} from "../domain/repositories/KeySetRepository"
import { deleteOperations } from "./operationLog"
import { deletePersonalRows, findPlaintextRows, reencryptPersonalRows } from "./personalRows"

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
  groupEncryptedAt: e2eeKeySets.groupEncryptedAt,
}

/**
 * 利用者の鍵の組の行をロックして読む（行がなければ null）。利用者の状態で受け付けを決める処理は、
 * どれも同じトランザクションの最初にこれを呼び、同じ利用者の要求を順に当てる（design.md の D1）
 */
export async function lockKeySet(tx: Tx, userId: string): Promise<KeySet | null> {
  const [row] = await tx.select(keySetColumns).from(e2eeKeySets).where(eq(e2eeKeySets.userId, userId)).for("update")
  return row ?? null
}

/** 利用者の鍵の組を、ロックせずに読む（行がなければ null）。書く処理の判定には使わない */
export async function readKeySet(executor: Pick<Db, "select">, userId: string): Promise<KeySet | null> {
  const [row] = await executor.select(keySetColumns).from(e2eeKeySets).where(eq(e2eeKeySets.userId, userId))
  return row ?? null
}

/** 鍵の組の行がない利用者の書き込みと、移行済みの判定を並ばせる advisory lock のキー */
function keylessWriteLockKey(userId: string) {
  return sql`hashtextextended(${`e2ee-keyless-write:${userId}`}, 0)`
}

/**
 * 利用者のデータを書く処理（sync.push・sync.merge）が、最初に呼ぶロック。
 * 鍵の組の行があれば lockKeySet と同じ。行がなければロックするものがないので、advisory lock を共有で取る。
 * これがないと、行がないときに始まった平文の書き込みが終わる前に、鍵の準備から移行済みの判定まで進めてしまう。
 * 利用者がいなければ DepartedUserError。退会の実行（#360）は lockOutWrites で同じロックを取るので、
 * ここを通った書き込みが終わるまで利用者は消えない。sync_operations には外部キーがなく、確かめないと記録が残る
 */
export async function lockKeySetForWrite(tx: Tx, userId: string): Promise<KeySet | null> {
  // 鍵の組の行は利用者と一緒に消えるので、ロックできれば利用者もいる
  const keySet = await lockKeySet(tx, userId)
  if (keySet) return keySet
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${keylessWriteLockKey(userId)})`)
  // 待っている間に鍵の組ができているか、利用者が消えているかもしれないので、読み直す
  const created = await lockKeySet(tx, userId)
  if (created) return created
  const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId))
  if (!user) throw new DepartedUserError()
  return null
}

/** 鍵の組の行がないときに始まった書き込みが終わるまで待ち、新しいものも待たせる。advisory lock は、いつも鍵の組の行より先に取る */
async function waitForKeylessWriters(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${keylessWriteLockKey(userId)})`)
}

/**
 * 鍵の組の行があってもなくても、その利用者の書き込みを全部止めるロック（グループの削除・退会の実行）。
 * 返すのは、ロックした鍵の組（行がなければ null。この後に鍵の準備で行ができると、その行のロックだけを取る書き込みは止まらない）
 */
export async function lockOutWrites(tx: Tx, userId: string): Promise<KeySet | null> {
  await waitForKeylessWriters(tx, userId)
  return lockKeySet(tx, userId)
}

const DAY_MS = 24 * 60 * 60 * 1000
/** 論理削除した包みを残す期間 */
export const DELETED_WRAP_RETENTION_MS = 30 * DAY_MS

/** 論理削除から 30 日たった包みを消し、件数を返す。論理削除されていない包み（deleted_at が NULL）は対象にならない */
export async function purgeDeletedWraps(db: Db, now: Date): Promise<number> {
  const rows = await db
    .delete(e2eeKeyWraps)
    .where(
      and(
        isNotNull(e2eeKeyWraps.deletedAt),
        lt(e2eeKeyWraps.deletedAt, new Date(now.getTime() - DELETED_WRAP_RETENTION_MS))
      )
    )
    .returning({ id: e2eeKeyWraps.id })
  return rows.length
}

/**
 * 期限を過ぎた包みの掃除を、1 日に 1 回まで流す関数を作る（otp_events の掃除と同じ形。インスタンスごとに数える）。
 * 失敗したら投げるので、呼び出し側で応答と切り離して流す（次の日にまた試す）
 */
export function createDailyWrapPurge(db: Db): (now: Date) => Promise<void> {
  let lastPurgedAt = 0
  return async (now) => {
    if (now.getTime() - lastPurgedAt < DAY_MS) return
    lastPurgedAt = now.getTime()
    await purgeDeletedWraps(db, now)
  }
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
    readonly keySet: KeySet | null,
    private readonly notices: NoticeWriter
  ) {}

  addNotice(kind: KeyNoticeKind, now: Date): Promise<void> {
    return this.notices.add([this.userId], { kind }, now)
  }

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

  startEncryption(now: Date): Promise<void> {
    return this.updateKeySet({ encryptionStartedAt: now })
  }

  reencryptRows(rows: readonly ReencryptedRow[]): Promise<number> {
    return reencryptPersonalRows(this.tx, this.userId, rows)
  }

  async hasPlaintextRows(): Promise<boolean> {
    return (await findPlaintextRows(this.tx, this.userId, 1)).length > 0
  }

  async completeMigration(now: Date): Promise<void> {
    await this.updateKeySet({ migratedAt: now })
    // 同じ利用者の書き込みは止まっているので、今ある記録はすべて migrated_at より前のもの。created_at では絞らない
    // （サーバーごとの時計のずれで、平文の記録を残さないため）
    await this.deleteSyncOperations()
  }

  requestReset(now: Date, executeAfter: Date): Promise<void> {
    return this.updateKeySet({ resetRequestedAt: now, resetExecuteAfter: executeAfter })
  }

  cancelReset(now: Date): Promise<void> {
    return this.updateKeySet({ resetRequestedAt: null, resetExecuteAfter: null, resetCancelledAt: now })
  }

  async executeReset(generation: number, now: Date): Promise<void> {
    await deletePersonalRows(this.tx, this.userId)
    await this.deleteSyncOperations()
    await this.tx
      .update(e2eeKeyWraps)
      .set({ deletedAt: now })
      .where(and(eq(e2eeKeyWraps.userId, this.userId), isNull(e2eeKeyWraps.deletedAt)))
    // DK が替わるので、公開鍵の組と、本人のグループの鍵の包みも開けなくなる。グループには「鍵待ち」で残る（#300）。
    // 「暗号化したグループに入った」印（groupEncryptedAt）は残す
    await this.tx.delete(e2eeIdentityKeys).where(eq(e2eeIdentityKeys.userId, this.userId))
    await this.tx.delete(e2eeGroupKeyWraps).where(eq(e2eeGroupKeyWraps.userId, this.userId))
    await this.tx.delete(groupJoinRequests).where(eq(groupJoinRequests.userId, this.userId))
    // 外部のエージェントのトークンは、前の DK を包んでいる。サーバーでは包み直せないので、どの環境のものも消す（#304）
    await this.tx.delete(mcpTokens).where(eq(mcpTokens.userId, this.userId))
    await this.updateKeySet({
      generation,
      authKeyHash: null,
      encryptionStartedAt: null,
      migratedAt: null,
      resetRequestedAt: null,
      resetExecuteAfter: null,
    })
  }

  private async updateKeySet(values: Partial<typeof e2eeKeySets.$inferInsert>): Promise<void> {
    await this.tx.update(e2eeKeySets).set(values).where(eq(e2eeKeySets.userId, this.userId))
  }

  private async deleteSyncOperations(): Promise<void> {
    await deleteOperations(this.tx, eq(syncOperations.userId, this.userId))
  }
}

export class DrizzleKeySetRepository implements KeySetRepository {
  /** @param limits 同期の行を書くときの時間の上限（テストで差し込む） */
  constructor(
    private readonly db: Db,
    private readonly limits: SyncWriteLimits = SYNC_WRITE_LIMITS
  ) {}

  async find(userId: string): Promise<{ keySet: KeySet; wraps: StoredKeyWrap[] } | null> {
    // 鍵の組と包みを別々の時点で読むと、間に作り直しが入ったときに合わない組を返すので、同じスナップショットで読む
    return this.db.transaction(
      async (tx) => {
        const keySet = await readKeySet(tx, userId)
        return keySet ? { keySet, wraps: await selectActiveWraps(tx, userId) } : null
      },
      { isolationLevel: "repeatable read", accessMode: "read only" }
    )
  }

  findPlaintextRows(userId: string, limit: number): Promise<PlaintextRow[]> {
    return findPlaintextRows(this.db, userId, limit)
  }

  async withLock<T>(
    userId: string,
    { create, waitForKeylessWrites = false, writesSyncRows = false }: LockOptions,
    work: (locked: LockedKeySet) => Promise<T>
  ): Promise<T> {
    return runWithNotices(this.db, async (tx, notices) => {
      const run = async () => {
        if (waitForKeylessWrites) await waitForKeylessWriters(tx, userId)
        // 同時に来た 2 つ目は、1 つ目のトランザクションが終わるまでここで待つ
        if (create) await tx.insert(e2eeKeySets).values({ userId }).onConflictDoNothing()
        return work(new LockedDrizzleKeySet(tx, userId, await lockKeySet(tx, userId), notices))
      }
      if (writesSyncRows) return withinSyncWriteWindow(tx, run, this.limits)
      // 鍵の組をロックしたままにして、同じ利用者の同期の書き込みを長く待たせない
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
      return run()
    })
  }
}
