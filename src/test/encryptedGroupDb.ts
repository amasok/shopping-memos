import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { GroupKeyService } from "@/modules/e2ee/application/services/GroupKeyService"
import { GroupMigrationService } from "@/modules/e2ee/application/services/GroupMigrationService"
import { IdentityKeyService } from "@/modules/e2ee/application/services/IdentityKeyService"
import { generateGroupKey, wrapForSelf, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { DrizzleGroupKeyRepository } from "@/modules/e2ee/infrastructure/DrizzleGroupKeyRepository"
import type { createE2eeFixture, KeyState } from "./e2eeDb"
import {
  accessOf,
  createDevice,
  encryptRows,
  identityInput,
  startInput,
  type TestDevice,
} from "./groupKeyDevice"

/** 暗号化したグループ（#300）を、本物の service を通して実 DB に用意する */
export function createEncryptedGroups(db: DrizzleDB, fixture: ReturnType<typeof createE2eeFixture>) {
  const repository = new DrizzleGroupKeyRepository(db)
  const keys = new GroupKeyService({ repository, canStart: () => true })
  const migration = new GroupMigrationService({ repository })
  const identities = new IdentityKeyService({ repository })

  /** 公開鍵を登録した利用者の端末 */
  async function device(state: KeyState = "migrated"): Promise<TestDevice> {
    const created = await createDevice(db, await fixture.user(state))
    await identities.registerIdentity(created.userId, await identityInput(created))
    return created
  }

  /** 平文の行を暗号化し直して、切り替え済みにする */
  async function finish(by: TestDevice, key: GroupKey): Promise<void> {
    const access = await accessOf(key)
    const { rows } = await migration.pendingRows(by.userId, access, 100)
    if (rows.length > 0) await migration.reencrypt(by.userId, access, (await encryptRows(key, rows)) as never)
    await migration.complete(by.userId, access)
  }

  return {
    keys,
    migration,
    identities,
    device,
    finish,
    /** 切り替え中のグループ。1 人目がオーナーで、prepare は切り替えの前に流す */
    async switching(count: number, prepare: (groupId: string, devices: TestDevice[]) => Promise<unknown> = async () => {}) {
      const devices = await Promise.all(Array.from({ length: count }, () => device()))
      const groupId = await fixture.group(...devices.map((d) => d.userId))
      await prepare(groupId, devices)
      const key = generateGroupKey(groupId, 1)
      await keys.start(devices[0].userId, await startInput(key, devices[0], devices.slice(1)))
      return { devices, groupId, key }
    },
    /** 切り替え済みのグループ。2 人目からは、まだアプリを開いていない（本人の鍵で包んだ包みがない） */
    async encrypted(count: number, prepare?: (groupId: string, devices: TestDevice[]) => Promise<unknown>) {
      const group = await this.switching(count, prepare)
      await finish(group.devices[0], group.key)
      return group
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
