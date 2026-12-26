import Dexie from "dexie"
import { ShoppingMemosDB, type KeyStoreRecord } from "@/lib/db"
import { getUserDb, userDbName } from "@/lib/db/userDb"
import { isUnlockExpired, type DeviceKey, type DeviceKeyStore } from "../domain/deviceKey"

/**
 * ユーザーの DB があるか。Dexie.exists は使わない。DB がないと一度作ってから消すので、
 * 起動のときに画面が同時に作った DB まで消してしまう
 */
async function hasDb(userId: string): Promise<boolean> {
  return typeof indexedDB !== "undefined" && (await Dexie.getDatabaseNames()).includes(userDbName(userId))
}

/** ユーザーの DB があるときだけ開く（読む・消すだけのために、DB を作らない） */
async function existingDb(userId: string): Promise<ShoppingMemosDB | null> {
  return (await hasDb(userId)) ? getUserDb(userId) : null
}

function keyOf(record: KeyStoreRecord | undefined): DeviceKey | null {
  return record?.id === "key" ? record : null
}

/** 今の鍵を読んで、変えるか消すかを 1 つのトランザクションで決める（ほかのタブと行き違わないように） */
async function changeKey(
  userId: string,
  change: (key: DeviceKey) => DeviceKey | null
): Promise<DeviceKey | null> {
  const db = await existingDb(userId)
  if (!db) return null
  return db.transaction("rw", db.keyStore, async () => {
    const current = keyOf(await db.keyStore.get("key"))
    if (!current) return null
    const next = change(current)
    if (!next) await db.keyStore.delete("key")
    else if (next !== current) await db.keyStore.put({ ...next, id: "key" })
    return next
  })
}

/**
 * 後始末のとき、画面の使っている接続が閉じられていても読み書きできるように、別の接続を使う。DB がなければ missing。
 * getUserDb と違い、Service Worker が新しくなるのを待たない（オフラインでもログアウトの後始末を止めないため。`e1.` は書かない）
 */
export async function withOwnConnection<T>(
  userId: string,
  work: (db: ShoppingMemosDB) => PromiseLike<T>,
  missing: T
): Promise<T> {
  if (!(await hasDb(userId))) return missing
  const db = new ShoppingMemosDB(userDbName(userId))
  try {
    return await work(db)
  } finally {
    db.close()
  }
}

/** 作り直しの写し。個人の行（resetCopy.ts）と、グループの鍵（groupKeyResetCopy.ts） */
const RESET_COPIES: KeyStoreRecord["id"][] = ["resetCopy", "groupKeyResetCopy"]

/** 作り直しの写しが、この端末にあるか。読めなければ例外 */
export const hasResetCopy = (userId: string): Promise<boolean> =>
  withOwnConnection(userId, async (db) => (await db.keyStore.bulkGet(RESET_COPIES)).some((copy) => copy !== undefined), false)

/** 作り直しの写しを消す（利用者が、消えると確かめてログアウトしたときだけ） */
export const removeResetCopy = (userId: string): Promise<void> =>
  withOwnConnection(userId, (db) => db.keyStore.bulkDelete(RESET_COPIES), undefined)

/** 端末の鍵を、ユーザーごとの DB の keyStore に置く（#299 の段階 3） */
export const deviceKeyStore: DeviceKeyStore = {
  async read(userId) {
    const db = await existingDb(userId)
    return db ? keyOf(await db.keyStore.get("key")) : null
  },

  async write(userId, key) {
    await getUserDb(userId).keyStore.put({ ...key, id: "key" })
  },

  touch: (userId, at) => changeKey(userId, (key) => ({ ...key, lastUsedAt: at })),

  expire: (userId, now) => changeKey(userId, (key) => (isUnlockExpired(key, now) ? null : key)),

  // 後始末でも使うので、clear と同じく Service Worker の入れ替えを待たない（#354）
  remove: (userId) => withOwnConnection(userId, (db) => db.keyStore.delete("key"), undefined),

  async readKeySet(userId) {
    const db = await existingDb(userId)
    const record = await db?.keyStore.get("keySet")
    return record?.id === "keySet" ? record : null
  },

  async writeKeySet(userId, generation, keySet) {
    const db = await existingDb(userId)
    if (!db) return
    await db.transaction("rw", db.keyStore, async () => {
      const key = keyOf(await db.keyStore.get("key"))
      if (key && key.generation < generation) await db.keyStore.delete("key")
      if (!keySet) {
        await db.keyStore.delete("keySet")
        return
      }
      // 同じ世代の暗号化は、始めたら戻らない。始める前に読んだ鍵の組で、始めた印を消さない
      const before = await db.keyStore.get("keySet")
      const started = before?.id === "keySet" && before.generation === generation && before.encryptionStarted
      await db.keyStore.put({ ...keySet, encryptionStarted: keySet.encryptionStarted || started, id: "keySet" })
    })
  },

  clear: (userId) => withOwnConnection(userId, (db) => db.keyStore.bulkDelete(["key", "keySet", "groupKeys"]), undefined),
}
