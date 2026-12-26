import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB } from "@/lib/db"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import { forceKind } from "@/test/forceKind"
import { createDeviceKeys } from "../../application/client/deviceKeys"
import type { OpenedKeys } from "../../application/client/keyOperations"
import { keyVault } from "../../application/client/keyVault"
import { decryptValue, encryptValue, generateDataKey, importAesKey } from "../../domain/crypto"
import { TOUCH_INTERVAL_MS, UNLOCK_TTL_MS, type KeySetCopy } from "../../domain/deviceKey"
import type { E2eeCell } from "../../domain/encryptedColumns"
import { deviceKeyStore } from "../deviceKeyStore"

/** 端末に残す鍵と、24 時間の期限（#299 の 3.1） */
const USER = "11111111-1111-4111-8111-111111111111"
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const START = 1_800_000_000_000

let clock = START
const keys = createDeviceKeys(deviceKeyStore, () => clock)

async function opened(generation = 1): Promise<OpenedKeys> {
  return {
    generation,
    accountKey: forceKind(new Uint8Array(32).fill(7)),
    dataKey: await importAesKey(generateDataKey()),
  }
}
const hold = async (method: "prf" | "persistent", generation = 1) => {
  const value = await opened(generation)
  await keys.hold(USER, value, method, keyVault.epoch(USER))
  return value
}
const isOpen = () => keyVault.getSnapshot().open?.userId === USER
/** 画面を読み込み直す（メモリの鍵が消え、端末の DB から読み戻す） */
async function reopen(): Promise<void> {
  keyVault.clear()
  await keys.restore(USER, keyVault.epoch(USER))
}

beforeEach(() => {
  clock = START
})
afterEach(async () => {
  vi.restoreAllMocks()
  keyVault.clear()
  await deleteUserDb(USER)
})

describe("端末に残した鍵", () => {
  it("読み込み直しても開いたままで、同じ鍵で読める", async () => {
    const { dataKey } = await hold("prf")
    const cell: E2eeCell = { table: "items", column: "name", rowId: USER }
    const value = await encryptValue({ version: 1, key: dataKey }, cell, "牛乳")
    await reopen()
    expect(await decryptValue(keys.currentKey(USER)!, cell, value)).toBe("牛乳")
  })

  it("端末に置いた鍵は取り出せない", async () => {
    await hold("prf")
    const record = await deviceKeyStore.read(USER)
    await expect(crypto.subtle.exportKey("raw", record!.dataKey)).rejects.toThrow()
  })

  it("パスキーで開いた端末には、アカウントの鍵を置かない", async () => {
    await hold("prf")
    expect(Object.keys((await getUserDb(USER).keyStore.get("key"))!).sort()).toEqual(
      ["dataKey", "generation", "id", "lastUsedAt", "method"]
    )
    expect(await keys.openStored(USER)).toBeNull()
  })

  it("パスキーで開けない端末は、置いたアカウントの鍵で開ける。パスキーで守ると消える", async () => {
    const value = await hold("persistent")
    expect((await keys.openStored(USER))?.accountKey).toEqual(new Uint8Array(32).fill(7))
    await keys.hold(USER, value, "prf", keyVault.epoch(USER))
    expect(await keys.openStored(USER)).toBeNull()
    expect((await deviceKeyStore.read(USER))?.accountKey).toBeUndefined()
  })

  it("ゲストの DB には何も置かない", async () => {
    await hold("persistent")
    const guest = new ShoppingMemosDB()
    expect(await guest.keyStore.count()).toBe(0)
    await guest.delete()
  })
})

describe("最後に使ってから 24 時間の期限", () => {
  it("最後に使ってから 24 時間を過ぎると、端末の鍵を消して閉じる", async () => {
    await hold("prf")
    clock += UNLOCK_TTL_MS + MINUTE
    await reopen()
    expect(isOpen()).toBe(false)
    expect(await deviceKeyStore.read(USER)).toBeNull()
  })

  it("23 時間 59 分では開いたまま", async () => {
    await hold("prf")
    clock += UNLOCK_TTL_MS - MINUTE
    await reopen()
    expect(isOpen()).toBe(true)
  })

  it("24 時間以内に使えば期限が延びる（23 時間後に使い、さらに 23 時間後に開く）", async () => {
    await hold("prf")
    clock += 23 * HOUR
    await keys.use(USER)
    clock += 23 * HOUR
    await reopen()
    expect(isOpen()).toBe(true)
  })

  it("開いたままの画面でも、24 時間を過ぎてから使うと閉じる", async () => {
    await hold("prf")
    clock += UNLOCK_TTL_MS + MINUTE
    expect(keys.currentKey(USER)).toBeNull()
    await keys.use(USER)
    expect(isOpen()).toBe(false)
    expect(await deviceKeyStore.read(USER)).toBeNull()
  })

  it("端末の時計が 24 時間より大きく戻っていたら閉じる", async () => {
    await hold("prf")
    clock -= UNLOCK_TTL_MS + MINUTE
    await reopen()
    expect(isOpen()).toBe(false)
  })

  it("パスキーで開けない端末は、48 時間後も開いたまま", async () => {
    await hold("persistent")
    clock += 48 * HOUR
    await reopen()
    expect(isOpen()).toBe(true)
    clock += 48 * HOUR
    await keys.use(USER)
    expect(keys.currentKey(USER)).not.toBeNull()
  })

  it("使った時刻を端末の DB に書くのは 5 分に 1 回まで", async () => {
    await hold("prf")
    const touch = vi.spyOn(deviceKeyStore, "touch")
    clock += TOUCH_INTERVAL_MS - 1
    await keys.use(USER)
    expect(touch).not.toHaveBeenCalled()
    clock += 1
    await keys.use(USER)
    await keys.use(USER)
    expect(touch).toHaveBeenCalledTimes(1)
    expect((await deviceKeyStore.read(USER))?.lastUsedAt).toBe(clock)
  })
})

describe("ほかのタブとの行き違い", () => {
  it("ほかのタブで使っていれば、期限を過ぎて見えても閉じない", async () => {
    await hold("prf")
    clock += UNLOCK_TTL_MS + MINUTE
    await deviceKeyStore.touch(USER, clock - MINUTE)
    await keys.use(USER)
    expect(keys.currentKey(USER)).not.toBeNull()
  })

  it("ほかのタブがログアウトして鍵を消したら、こちらも閉じ、鍵を作り直さない", async () => {
    await hold("persistent")
    await deviceKeyStore.clear(USER)
    clock += TOUCH_INTERVAL_MS
    await keys.use(USER)
    expect(isOpen()).toBe(false)
    expect(await getUserDb(USER).keyStore.count()).toBe(0)
  })

  it("ほかのタブでパスキーで守るように替えたら、こちらにも期限が付く", async () => {
    const value = await hold("persistent")
    await deviceKeyStore.write(USER, { generation: 1, method: "prf", dataKey: value.dataKey, lastUsedAt: clock })
    clock += TOUCH_INTERVAL_MS
    await keys.use(USER)
    expect(keyVault.getSnapshot().open?.method).toBe("prf")
  })

  it("書いている途中でログアウトしたら、鍵を残さない", async () => {
    const write = deviceKeyStore.write
    vi.spyOn(deviceKeyStore, "write").mockImplementation(async (userId, key) => {
      await write(userId, key)
      keyVault.clear()
    })
    await hold("persistent")
    expect(isOpen()).toBe(false)
    expect(await deviceKeyStore.read(USER)).toBeNull()
  })

  /** ほかのタブの revoke。このタブのメモリの clear は起きず、共有の localStorage の印だけが変わる */
  const revokeInOtherTab = () => keyVault.revoke(USER)

  it("ほかのタブでログアウトした後に解除が終わっても、DB を作り直さず、鍵も開かない", async () => {
    const startedAt = keyVault.epoch(USER)
    revokeInOtherTab()
    await keys.hold(USER, await opened(), "persistent", startedAt)
    expect(isOpen()).toBe(false)
    expect(await Dexie.getDatabaseNames()).not.toContain(userDbName(USER))
  })

  it("鍵を端末に書いている間にほかのタブでログアウトしたら、メモリにも端末にも残さない", async () => {
    const write = deviceKeyStore.write
    vi.spyOn(deviceKeyStore, "write").mockImplementation(async (userId, key) => {
      revokeInOtherTab()
      await write(userId, key)
    })
    await hold("persistent")
    expect(isOpen()).toBe(false)
    expect(await deviceKeyStore.read(USER)).toBeNull()
  })

  it("ほかのタブのログアウトで端末の DB が消えて書けなかったら、メモリの鍵も閉じる", async () => {
    const failing = (logout: boolean) =>
      createDeviceKeys({
        write: async () => {
          if (logout) keyVault.revoke(USER)
          throw new Error("DatabaseClosedError")
        },
        remove: async () => {},
      } as unknown as Parameters<typeof createDeviceKeys>[0])
    const value = await opened()
    await failing(true).hold(USER, value, "prf", keyVault.epoch(USER))
    expect(keyVault.getSnapshot().open).toBeNull()
    // ログアウトしていなければ、置けない端末としてメモリだけで持つ
    await failing(false).hold(USER, value, "prf", keyVault.epoch(USER))
    expect(keyVault.getSnapshot().open?.dataKey).toBe(value.dataKey)
  })

  it("ほかのユーザーのログアウトでは、開いている途中の鍵を捨てない", async () => {
    const startedAt = keyVault.epoch(USER)
    keyVault.revoke("22222222-2222-4222-8222-222222222222")
    await keys.hold(USER, await opened(), "persistent", startedAt)
    expect(isOpen()).toBe(true)
  })

  it("読み戻している途中でログアウトしたら、開かない", async () => {
    await hold("prf")
    keyVault.clear()
    const startedAt = keyVault.epoch(USER)
    const restoring = keys.restore(USER, startedAt)
    keyVault.clear()
    await restoring
    expect(isOpen()).toBe(false)
  })
})

describe("端末に置けないとき", () => {
  it("CryptoKey を置けなければメモリだけで持ち、読み込み直すと閉じる", async () => {
    vi.spyOn(deviceKeyStore, "write").mockRejectedValue(new DOMException("x", "DataCloneError"))
    await hold("prf")
    clock += TOUCH_INTERVAL_MS
    await keys.use(USER)
    expect(isOpen()).toBe(true)
    await reopen()
    expect(isOpen()).toBe(false)
  })

  it("替えるときに置けなければ、前に置いたアカウントの鍵も残さない", async () => {
    const value = await hold("persistent")
    vi.spyOn(deviceKeyStore, "write").mockRejectedValue(new Error("x"))
    await keys.hold(USER, value, "prf", keyVault.epoch(USER))
    expect(await deviceKeyStore.read(USER)).toBeNull()
  })

  it("期限が切れたかを DB で確かめられなければ、閉じる", async () => {
    await hold("prf")
    clock += UNLOCK_TTL_MS + MINUTE
    vi.spyOn(deviceKeyStore, "expire").mockRejectedValue(new Error("x"))
    await keys.use(USER)
    expect(isOpen()).toBe(false)
  })
})

describe("包みの写し", () => {
  const copy = (generation: number): KeySetCopy => ({ generation, wraps: [], encryptionStarted: false })

  it("サーバーの鍵の組を覚え、世代が上がったら前の鍵を捨てる", async () => {
    await hold("prf")
    await keys.rememberKeySet(USER, 1, copy(1))
    expect(await keys.readKeySet(USER)).toMatchObject(copy(1))
    expect(isOpen()).toBe(true)
    await keys.rememberKeySet(USER, 2, null)
    expect(isOpen()).toBe(false)
    expect(await keys.readKeySet(USER)).toBeNull()
    expect(await deviceKeyStore.read(USER)).toBeNull()
  })

  it("暗号化が始まった印は、始める前に読んだ同じ世代の鍵の組では消えず、世代が上がると消える", async () => {
    await hold("prf")
    await deviceKeyStore.writeKeySet(USER, 1, { ...copy(1), encryptionStarted: true })
    await deviceKeyStore.writeKeySet(USER, 1, copy(1))
    expect(await keys.readKeySet(USER)).toMatchObject({ encryptionStarted: true })
    await deviceKeyStore.writeKeySet(USER, 2, copy(2))
    expect(await keys.readKeySet(USER)).toMatchObject({ generation: 2, encryptionStarted: false })
  })

  it("ユーザーの DB がなければ、作らない", async () => {
    await keys.rememberKeySet(USER, 1, copy(1))
    await keys.restore(USER, keyVault.epoch(USER))
    expect(await Dexie.exists(userDbName(USER))).toBe(false)
  })
})

it("起動の読み戻しと同時にユーザーの DB が作られても、その DB を消さない", async () => {
  const restoring = keys.restore(USER, keyVault.epoch(USER))
  const reading = keys.readKeySet(USER)
  await getUserDb(USER).items.put({ id: "i1", name: "牛乳" } as never)
  await Promise.all([restoring, reading])
  // 同じ名前の DB の要求は順に処理されるので、開き直せたときには、残っていた削除も済んでいる
  getUserDb(USER).close()
  const reopened = await new Dexie(userDbName(USER)).open()
  expect(await reopened.table("items").count()).toBe(1)
  reopened.close()
})

it("版 10 の DB を開くと、データを残したまま keyStore が足される", async () => {
  const old = new Dexie(userDbName(USER))
  old.version(10).stores({ items: "id", meta: "key" })
  await old.table("items").put({ id: "i1", name: "牛乳" })
  old.close()
  await hold("prf")
  expect(await getUserDb(USER).items.get("i1")).toMatchObject({ name: "牛乳" })
  expect(await getUserDb(USER).keyStore.count()).toBe(1)
})
