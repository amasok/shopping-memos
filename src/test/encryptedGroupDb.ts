import { eq, sql } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import * as schema from "@/infrastructure/db/drizzle/schema"
import { GroupKeyService } from "@/modules/e2ee/application/services/GroupKeyService"
import { IdentityKeyService } from "@/modules/e2ee/application/services/IdentityKeyService"
import { generateGroupKey, wrapForSelf, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { E2EE_ROW_TABLES, type E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { DrizzleGroupKeyRepository } from "@/modules/e2ee/infrastructure/DrizzleGroupKeyRepository"
import { scanPlaintext, TABLES } from "@/modules/e2ee/infrastructure/encryptedRows"
import { groupCondition } from "@/modules/e2ee/infrastructure/groupRows"
import { EncryptedGroupService } from "@/modules/identity/application/services/EncryptedGroupService"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import type { createE2eeFixture, KeyState } from "./e2eeDb"
import { accessOf, createDevice, distribution, encryptRows, groupValue, identityInput, type TestDevice } from "./groupKeyDevice"

const GROUP_NAME = "家族"

type Prepare = (groupId: string, devices: TestDevice[]) => Promise<unknown>

/** 暗号化したグループ（#300）を、本物の作成の処理（createEncrypted）を通して実 DB に用意する */
export function createEncryptedGroups(db: DrizzleDB, fixture: ReturnType<typeof createE2eeFixture>) {
  const repository = new DrizzleGroupKeyRepository(db)
  const keys = new GroupKeyService({ repository })
  const identities = new IdentityKeyService({ repository })

  /** 公開鍵を登録した利用者の端末 */
  async function device(state: KeyState = "migrated"): Promise<TestDevice> {
    const created = await createDevice(db, await fixture.user(state))
    await identities.registerIdentity(created.userId, await identityInput(created))
    return created
  }

  /** DB に平文で直接入れた行を、グループの鍵の値にする */
  async function encryptPlainRows(key: GroupKey, tables: readonly E2eeTable[]): Promise<void> {
    const isPlain = (value: string) => parseE1Envelope(value)?.scope !== "group"
    for (const table of tables) {
      const found = await scanPlaintext(db, table, groupCondition(db, table, key.groupId), isPlain, Infinity)
      for (const { id, values } of await encryptRows(key, found.map((row) => ({ table, ...row })))) {
        await db.update(TABLES[table]).set({ ...values, updatedAt: sql`now()` }).where(eq(TABLES[table].id, id))
      }
    }
  }

  /** 1 人目がオーナーの暗号化したグループを作り、2 人目からを、鍵の包みと一緒に足す（お知らせは出さない） */
  async function create(count: number) {
    const devices = await Promise.all(Array.from({ length: count }, () => device()))
    const [owner, ...others] = devices
    const groupId = crypto.randomUUID()
    fixture.trackGroup(groupId)
    const key = generateGroupKey(groupId, 1)
    const { accessHash, self, others: wraps } = await distribution(key, owner, others)
    const name = await groupValue(key, { table: "groups", column: "name", rowId: groupId }, GROUP_NAME)
    // アプリの db を読み込むので、テストが接続先を決めた後に import する
    const { DrizzleGroupRepository } = await import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository")
    const { createdAt } = await new EncryptedGroupService({ repository: new DrizzleGroupRepository() }).create(owner.userId, name, {
      groupId, identityProof: owner.identity.proof, keyId: key.keyId, accessHash, self,
    })
    for (const { userId, sealed, memberProof } of wraps) {
      await db
        .insert(schema.groupMembers)
        .values({ id: crypto.randomUUID(), groupId, userId, role: "member", joinedAt: createdAt })
      await db.insert(schema.e2eeGroupKeyWraps).values({ keyId: key.keyId, userId, sealed, selfWrapped: null, memberProof })
      await db.update(schema.e2eeKeySets).set({ groupEncryptedAt: createdAt }).where(eq(schema.e2eeKeySets.userId, userId))
    }
    return { devices, groupId, key }
  }

  return {
    keys,
    identities,
    device,
    /** 切り替え中のグループ（名前と、prepare で入れた行は平文のまま） */
    async switching(count: number, prepare: Prepare = async () => {}) {
      const group = await create(count)
      await db.update(schema.groups).set({ migratedAt: null, name: GROUP_NAME }).where(eq(schema.groups.id, group.groupId))
      await prepare(group.groupId, group.devices)
      return group
    },
    /**
     * 切り替え済みのグループ。1 人目がオーナーで、2 人目からは、まだアプリを開いていない（本人の鍵で包んだ包みがない）。
     * prepare で平文のまま入れた行は、グループの鍵の値にする
     */
    async encrypted(count: number, prepare: Prepare = async () => {}) {
      const group = await create(count)
      await prepare(group.groupId, group.devices)
      await encryptPlainRows(group.key, E2EE_ROW_TABLES)
      return group
    },
    /** fixture.group で作った平文のグループを、前の版のアプリが切り替えた後の形にする。devices は今のメンバーの全員 */
    async switchOver(groupId: string, [by, ...others]: readonly TestDevice[]): Promise<GroupKey> {
      const key = generateGroupKey(groupId, 1)
      const { accessHash, self, others: wraps } = await distribution(key, by, others)
      const done = await repository.withGroupLock(by.userId, groupId, { keySets: "all", group: "update" }, async (locked) => {
        const { keyId: id, version } = key
        const { selfWrapped, memberProof } = self
        await locked.installKey({ id, groupId, version, previousWrapped: null, accessHash, createdBy: by.userId }, [
          { userId: by.userId, sealed: null, selfWrapped, memberProof },
          ...wraps.map((wrap) => ({ userId: wrap.userId, sealed: wrap.sealed, selfWrapped: null, memberProof: wrap.memberProof })),
        ])
        const now = new Date()
        await locked.startEncryption(now)
        await locked.completeMigration(now)
      })
      if (!done) throw new Error("メンバーでない端末では切り替えられません")
      await encryptPlainRows(key, ["groups", ...E2EE_ROW_TABLES])
      return key
    },
    /** 受け取った鍵を、本人の鍵で包んで置く（鍵を持つ人になる） */
    async openApp(by: TestDevice, key: GroupKey): Promise<void> {
      await keys.saveSelfWrap(by.userId, {
        ...(await accessOf(key)),
        generation: by.generation,
        selfWrapped: await wrapForSelf(by.dataKey, by.userId, key),
      })
    },
  }
}
