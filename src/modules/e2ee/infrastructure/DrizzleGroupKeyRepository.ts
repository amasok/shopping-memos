import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import {
  e2eeGroupKeys,
  e2eeGroupKeyWraps,
  e2eeIdentityKeys,
  e2eeKeySets,
  groupJoinRequests,
  groupMembers,
  groupQrInvites,
  groups,
} from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { GroupEncryption } from "../domain/groupEncryption"
import type {
  GroupKeyRepository,
  GroupKeyState,
  GroupKeyWrap,
  GroupLockOptions,
  GroupPlaintextRow,
  GroupReencryptedRow,
  LockedGroup,
  LockedIdentity,
  MyGroupWraps,
  OwnChainKey,
  StoredGroupKey,
  StoredIdentity,
} from "../domain/repositories/GroupKeyRepository"
import type { KeySet } from "../domain/repositories/KeySetRepository"
import { lockKeySet } from "./DrizzleKeySetRepository"
import type { Reader } from "./encryptedRows"
import { groupEncryptionColumns } from "./groupEncryptionState"
import { deleteGroupOperations, findGroupPlaintextRows, reencryptGroupRows } from "./groupRows"

type Db = PostgresJsDatabase<typeof schema>

/** 鍵の組をロックした後にメンバーが増えていたら、読み直してやり直す回数 */
const MEMBER_LOCK_MAX_ATTEMPTS = 5

const identityColumns = {
  userId: e2eeIdentityKeys.userId,
  generation: e2eeIdentityKeys.generation,
  publicKey: e2eeIdentityKeys.publicKey,
  wrappedPrivateKey: e2eeIdentityKeys.wrappedPrivateKey,
  proofHash: e2eeIdentityKeys.proofHash,
}

const groupKeyColumns = {
  id: e2eeGroupKeys.id,
  groupId: e2eeGroupKeys.groupId,
  version: e2eeGroupKeys.version,
  previousWrapped: e2eeGroupKeys.previousWrapped,
  accessHash: e2eeGroupKeys.accessHash,
}

/** グループの今のメンバー（ID の順） */
export async function readMemberIds(executor: Reader, groupId: string): Promise<string[]> {
  const rows = await executor
    .select({ userId: groupMembers.userId })
    .from(groupMembers)
    .where(eq(groupMembers.groupId, groupId))
    .orderBy(asc(groupMembers.userId))
  return rows.map((row) => row.userId)
}

/**
 * 本人の包みと鎖を、グループごとに返す。包みのある一番新しい版までで切る（それより新しい鍵は本人のものではない）
 * @param groupId 省くと、消えたグループも含む全部
 */
export async function readOwnChains(executor: Reader, userId: string, groupId?: string): Promise<Map<string, OwnChainKey[]>> {
  const newest = executor
    .select({ groupId: e2eeGroupKeys.groupId, version: sql<number>`max(${e2eeGroupKeys.version})`.as("newest") })
    .from(e2eeGroupKeyWraps)
    .innerJoin(e2eeGroupKeys, eq(e2eeGroupKeys.id, e2eeGroupKeyWraps.keyId))
    .where(and(eq(e2eeGroupKeyWraps.userId, userId), groupId ? eq(e2eeGroupKeys.groupId, groupId) : undefined))
    .groupBy(e2eeGroupKeys.groupId)
    .as("own_newest")
  const rows = await executor
    .select({
      groupId: e2eeGroupKeys.groupId,
      keyId: e2eeGroupKeys.id,
      version: e2eeGroupKeys.version,
      previousWrapped: e2eeGroupKeys.previousWrapped,
      sealed: e2eeGroupKeyWraps.sealed,
      selfWrapped: e2eeGroupKeyWraps.selfWrapped,
    })
    .from(e2eeGroupKeys)
    .innerJoin(newest, and(eq(newest.groupId, e2eeGroupKeys.groupId), sql`${e2eeGroupKeys.version} <= ${newest.version}`))
    .leftJoin(
      e2eeGroupKeyWraps,
      and(eq(e2eeGroupKeyWraps.keyId, e2eeGroupKeys.id), eq(e2eeGroupKeyWraps.userId, userId))
    )
    .orderBy(asc(e2eeGroupKeys.groupId), asc(e2eeGroupKeys.version))
  const chains = new Map<string, OwnChainKey[]>()
  for (const { groupId: id, ...key } of rows) chains.set(id, [...(chains.get(id) ?? []), key])
  return chains
}

class LockedDrizzleIdentity implements LockedIdentity {
  constructor(
    private readonly tx: DbTransaction,
    private readonly userId: string,
    readonly keySet: KeySet | null
  ) {}

  async identity(): Promise<StoredIdentity | null> {
    const [row] = await this.tx.select(identityColumns).from(e2eeIdentityKeys).where(eq(e2eeIdentityKeys.userId, this.userId))
    return row ?? null
  }

  async saveIdentity(identity: Omit<StoredIdentity, "userId">): Promise<void> {
    await this.tx
      .insert(e2eeIdentityKeys)
      .values({ userId: this.userId, ...identity })
      .onConflictDoUpdate({ target: e2eeIdentityKeys.userId, set: { ...identity, createdAt: sql`now()` } })
  }

  async dropSealedWraps(memberProofs: readonly { keyId: string; memberProof: string }[]): Promise<void> {
    const own = eq(e2eeGroupKeyWraps.userId, this.userId)
    await this.tx.delete(e2eeGroupKeyWraps).where(and(own, isNull(e2eeGroupKeyWraps.selfWrapped)))
    await this.tx.update(e2eeGroupKeyWraps).set({ sealed: null }).where(own)
    for (const { keyId, memberProof } of memberProofs) {
      await this.tx.update(e2eeGroupKeyWraps).set({ memberProof }).where(and(own, eq(e2eeGroupKeyWraps.keyId, keyId)))
    }
    await this.tx.delete(groupJoinRequests).where(eq(groupJoinRequests.userId, this.userId))
  }
}

/** グループの行をロックした後に作る。招待（DrizzleGroupInviteRepository）とグループの作成でも使う */
export class LockedDrizzleGroup implements LockedGroup {
  constructor(
    protected readonly tx: DbTransaction,
    readonly group: GroupEncryption,
    readonly memberIds: readonly string[],
    readonly keySets: ReadonlyMap<string, KeySet>
  ) {}

  async key(keyId: string): Promise<StoredGroupKey | null> {
    const [row] = await this.tx
      .select(groupKeyColumns)
      .from(e2eeGroupKeys)
      .where(and(eq(e2eeGroupKeys.id, keyId), eq(e2eeGroupKeys.groupId, this.group.id)))
    return row ?? null
  }

  async identities(userIds: readonly string[]): Promise<Map<string, StoredIdentity>> {
    if (userIds.length === 0) return new Map()
    const rows = await this.tx
      .select(identityColumns)
      .from(e2eeIdentityKeys)
      .innerJoin(
        e2eeKeySets,
        and(eq(e2eeKeySets.userId, e2eeIdentityKeys.userId), eq(e2eeKeySets.generation, e2eeIdentityKeys.generation))
      )
      .where(and(inArray(e2eeIdentityKeys.userId, [...userIds]), isNotNull(e2eeKeySets.authKeyHash)))
    return new Map(rows.map((row) => [row.userId, row]))
  }

  async wrappedMemberIds(keyId: string): Promise<string[]> {
    const rows = await this.tx
      .select({ userId: e2eeGroupKeyWraps.userId })
      .from(e2eeGroupKeyWraps)
      .where(eq(e2eeGroupKeyWraps.keyId, keyId))
    const members = new Set(this.memberIds)
    return rows.flatMap(({ userId }) => (members.has(userId) ? userId : []))
  }

  async installKey(key: StoredGroupKey & { createdBy: string }, wraps: readonly GroupKeyWrap[]): Promise<boolean> {
    const inserted = await this.tx.insert(e2eeGroupKeys).values(key).onConflictDoNothing().returning({ id: e2eeGroupKeys.id })
    if (inserted.length === 0) return false
    await this.tx.insert(e2eeGroupKeyWraps).values(wraps.map((wrap) => ({ keyId: key.id, ...wrap })))
    await this.tx.update(groups).set({ currentKeyId: key.id, rotationNeededAt: null }).where(eq(groups.id, this.group.id))
    await this.tx.delete(groupQrInvites).where(eq(groupQrInvites.groupId, this.group.id))
    return true
  }

  async startEncryption(now: Date): Promise<void> {
    await this.tx.update(groups).set({ encryptionStartedAt: now }).where(eq(groups.id, this.group.id))
    await this.tx
      .update(e2eeKeySets)
      .set({ groupEncryptedAt: now })
      .where(and(inArray(e2eeKeySets.userId, [...this.memberIds]), isNull(e2eeKeySets.groupEncryptedAt)))
  }

  async saveSelfWrap(keyId: string, userId: string, selfWrapped: string): Promise<boolean> {
    const rows = await this.tx
      .update(e2eeGroupKeyWraps)
      .set({ selfWrapped })
      .where(and(eq(e2eeGroupKeyWraps.keyId, keyId), eq(e2eeGroupKeyWraps.userId, userId)))
      .returning({ keyId: e2eeGroupKeyWraps.keyId })
    return rows.length > 0
  }

  async replaceWrap(
    keyId: string,
    { userId, selfWrapped, memberProof }: { userId: string; selfWrapped: string; memberProof: string }
  ): Promise<void> {
    const values = { sealed: null, selfWrapped, memberProof }
    await this.tx
      .insert(e2eeGroupKeyWraps)
      .values({ keyId, userId, ...values })
      .onConflictDoUpdate({ target: [e2eeGroupKeyWraps.keyId, e2eeGroupKeyWraps.userId], set: values })
    await this.tx
      .delete(groupJoinRequests)
      .where(and(eq(groupJoinRequests.groupId, this.group.id), eq(groupJoinRequests.userId, userId)))
  }

  async findPlaintextRows(limit: number): Promise<GroupPlaintextRow[]> {
    return findGroupPlaintextRows(this.tx, this.group.id, await this.keyIds(), limit)
  }

  async reencryptRows(rows: readonly GroupReencryptedRow[]): Promise<number> {
    return reencryptGroupRows(this.tx, this.group.id, await this.keyIds(), rows)
  }

  async completeMigration(now: Date): Promise<void> {
    await this.tx.update(groups).set({ migratedAt: now }).where(eq(groups.id, this.group.id))
    await deleteGroupOperations(this.tx, this.group.id)
  }

  /** このグループの鍵の ID（前の版も含む） */
  private async keyIds(): Promise<Set<string>> {
    const rows = await this.tx
      .select({ id: e2eeGroupKeys.id })
      .from(e2eeGroupKeys)
      .where(eq(e2eeGroupKeys.groupId, this.group.id))
    return new Set(rows.map((row) => row.id))
  }
}

export class DrizzleGroupKeyRepository implements GroupKeyRepository {
  constructor(private readonly db: Db) {}

  readMyWraps(userId: string): Promise<MyGroupWraps> {
    return this.readSnapshot(async (tx) => {
      const [identity] = await tx
        .select({
          generation: e2eeIdentityKeys.generation,
          publicKey: e2eeIdentityKeys.publicKey,
          wrappedPrivateKey: e2eeIdentityKeys.wrappedPrivateKey,
        })
        .from(e2eeIdentityKeys)
        .where(eq(e2eeIdentityKeys.userId, userId))
      const chains = await readOwnChains(tx, userId)
      return {
        identity: identity ?? null,
        groups: [...chains].map(([groupId, chain]) => ({ groupId, chain })),
      }
    })
  }

  readState(userId: string, groupId: string): Promise<GroupKeyState | null> {
    return this.readSnapshot(async (tx) => {
      const memberIds = await readMemberIds(tx, groupId)
      if (!memberIds.includes(userId)) return null
      const [group] = await tx.select(groupEncryptionColumns).from(groups).where(eq(groups.id, groupId))
      if (!group) return null
      const members = await tx
        .select({
          userId: groupMembers.userId,
          authKeyHash: e2eeKeySets.authKeyHash,
          migratedAt: e2eeKeySets.migratedAt,
          publicKey: e2eeIdentityKeys.publicKey,
          memberProof: e2eeGroupKeyWraps.memberProof,
        })
        .from(groupMembers)
        .leftJoin(e2eeKeySets, eq(e2eeKeySets.userId, groupMembers.userId))
        .leftJoin(
          e2eeIdentityKeys,
          and(
            eq(e2eeIdentityKeys.userId, groupMembers.userId),
            eq(e2eeIdentityKeys.generation, e2eeKeySets.generation),
            isNotNull(e2eeKeySets.authKeyHash)
          )
        )
        .leftJoin(
          e2eeGroupKeyWraps,
          and(eq(e2eeGroupKeyWraps.userId, groupMembers.userId), eq(e2eeGroupKeyWraps.keyId, group.currentKeyId ?? ""))
        )
        .where(eq(groupMembers.groupId, groupId))
        .orderBy(asc(groupMembers.userId))
      const selfHolders = await tx
        .selectDistinct({ userId: e2eeGroupKeyWraps.userId })
        .from(e2eeGroupKeyWraps)
        .innerJoin(e2eeGroupKeys, eq(e2eeGroupKeys.id, e2eeGroupKeyWraps.keyId))
        .where(and(eq(e2eeGroupKeys.groupId, groupId), isNotNull(e2eeGroupKeyWraps.selfWrapped)))
      const withSelf = new Set(selfHolders.map((row) => row.userId))
      return {
        group,
        chain: (await readOwnChains(tx, userId, groupId)).get(groupId) ?? [],
        members: members.map(({ authKeyHash, migratedAt, ...member }) => ({
          ...member,
          ready: member.publicKey !== null && authKeyHash !== null && migratedAt !== null,
          hasWrap: member.memberProof !== null,
          holdsKey: member.memberProof !== null && withSelf.has(member.userId),
        })),
      }
    })
  }

  async withIdentityLock<T>(userId: string, work: (locked: LockedIdentity) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
      return work(new LockedDrizzleIdentity(tx, userId, await lockKeySet(tx, userId)))
    })
  }

  async withGroupLock<T>(
    userId: string,
    groupId: string,
    options: GroupLockOptions,
    work: (locked: LockedGroup) => Promise<T>
  ): Promise<{ result: T } | null> {
    for (let attempt = 1; attempt <= MEMBER_LOCK_MAX_ATTEMPTS; attempt++) {
      const outcome = await this.db.transaction(async (tx) => {
        // 長いトランザクションを作らない（pull のカーソルの 60 秒のさかのぼりの前提。sync.push と同じ）
        await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
        const locked = await this.lockGroup(tx, userId, groupId, options)
        return typeof locked === "string" ? locked : { result: await work(locked) }
      })
      if (outcome === "not-member") return null
      if (outcome !== "members-changed") return outcome
    }
    throw new Error("グループのメンバーが続けて増えたため、鍵の操作を終えられませんでした")
  }

  /** 鍵の組（ID の順）→ グループの行、の順にロックする（sync.push・グループの削除と同じ順） */
  private async lockGroup(
    tx: DbTransaction,
    userId: string,
    groupId: string,
    options: GroupLockOptions
  ): Promise<LockedDrizzleGroup | "not-member" | "members-changed"> {
    // メンバーでない人の要求で、メンバーの鍵の組をロックしない
    const before = await readMemberIds(tx, groupId)
    if (!before.includes(userId)) return "not-member"
    const targets = { all: before, self: [userId], none: [] }[options.keySets]
    const keySets = new Map<string, KeySet>()
    // 並べ方は、グループの削除（DrizzleGroupRepository）と同じにする
    for (const id of [...targets].sort()) {
      const keySet = await lockKeySet(tx, id)
      if (keySet) keySets.set(id, keySet)
    }
    const [group] = await tx.select(groupEncryptionColumns).from(groups).where(eq(groups.id, groupId)).for(options.group)
    // 待っている間に、グループが消えたか、メンバーが替わったかもしれないので読み直す
    const memberIds = await readMemberIds(tx, groupId)
    if (!group || !memberIds.includes(userId)) return "not-member"
    if (options.keySets === "all" && memberIds.some((id) => !before.includes(id))) return "members-changed"
    return new LockedDrizzleGroup(tx, group, memberIds, keySets)
  }

  /** 別々の時点の鍵と包みを混ぜて返さないよう、1 つのスナップショットで読む */
  private readSnapshot<T>(work: (tx: DbTransaction) => Promise<T>): Promise<T> {
    return this.db.transaction(work, { isolationLevel: "repeatable read", accessMode: "read only" })
  }
}
