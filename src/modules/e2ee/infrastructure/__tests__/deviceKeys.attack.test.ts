import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import { createDeviceKeys } from "../../application/client/deviceKeys"
import type { OpenedKeys } from "../../application/client/keyOperations"
import { keyVault } from "../../application/client/keyVault"
import { generateAccountKey, generateDataKey, importAesKey } from "../../domain/crypto"
import { isUnlockExpired, TOUCH_INTERVAL_MS, UNLOCK_TTL_MS, type KeySetCopy } from "../../domain/deviceKey"
import { deviceKeyStore } from "../deviceKeyStore"

/** 端末に残す鍵の境界と失敗（#299 の 3.1） */
const USER = "22222222-2222-4222-8222-222222222222"
const OTHER = "33333333-3333-4333-8333-333333333333"
const START = 1_800_000_000_000

let clock = START
let keys = createDeviceKeys(deviceKeyStore, () => clock)

async function opened(generation = 1): Promise<OpenedKeys> {
  return { generation, accountKey: generateAccountKey(), dataKey: await importAesKey(generateDataKey()) }
}
const hold = async (method: "prf" | "persistent" = "prf", generation = 1) => {
  await keys.hold(USER, await opened(generation), method, keyVault.epoch(USER))
}
const openState = () => keyVault.getSnapshot().open
async function reopen(userId = USER): Promise<void> {
  keyVault.clear()
  await keys.restore(userId, keyVault.epoch(userId))
}
const copy = (generation: number): KeySetCopy => ({ generation, wraps: [], encryptionStarted: true })

beforeEach(() => {
  clock = START
  keys = createDeviceKeys(deviceKeyStore, () => clock)
})
afterEach(async () => {
  vi.restoreAllMocks()
  keyVault.clear()
  await deleteUserDb(USER)
  await deleteUserDb(OTHER)
})

describe("期限の境界と時計のずれ", () => {
  it.each([
    ["ちょうど 24 時間", UNLOCK_TTL_MS, true],
    ["24 時間と 1 ミリ秒", UNLOCK_TTL_MS + 1, false],
    ["ちょうど 24 時間戻った時計", -UNLOCK_TTL_MS, true],
    ["24 時間と 1 ミリ秒戻った時計", -UNLOCK_TTL_MS - 1, false],
  ])("%sでは、開いたまま = %s", async (_label, delta, stays) => {
    await hold("prf")
    clock += delta
    expect(keys.currentKey(USER) !== null).toBe(stays)
    await reopen()
    expect(openState() !== null).toBe(stays)
  })

  it.each([[Number.NaN], [undefined as unknown as number], [Number.POSITIVE_INFINITY]])(
    "最後に使った時刻が壊れている（%s）prf の鍵は、切れたことにする",
    (lastUsedAt) => {
      expect(isUnlockExpired({ method: "prf", lastUsedAt }, START)).toBe(true)
    }
  )

  it("ほかの利用者の鍵としては使えず、ほかの利用者の読み戻しでも開かない", async () => {
    await hold("persistent")
    expect(keys.currentKey(OTHER)).toBeNull()
    expect(await keys.openStored(OTHER)).toBeNull()
    await reopen(OTHER)
    expect(openState()).toBeNull()
    // 読むだけでは、ほかの利用者の DB を作らない
    expect(await Dexie.exists(userDbName(OTHER))).toBe(false)
  })
})

describe("途中の切り替えと失敗", () => {
  it("鍵を開き始めた後にログアウトしていたら、端末にも置かない", async () => {
    const startedAt = keyVault.epoch(USER)
    keyVault.clear()
    await keys.hold(USER, await opened(), "persistent", startedAt)
    expect(openState()).toBeNull()
    expect(await Dexie.exists(userDbName(USER))).toBe(false)
  })

  it("読み戻しの途中で新しい鍵を開いたら、前の鍵で上書きしない", async () => {
    await hold("prf", 1)
    keyVault.clear()
    const restoring = keys.restore(USER, keyVault.epoch(USER))
    keyVault.setOpen(
      { userId: USER, generation: 2, method: "prf", dataKey: (await opened(2)).dataKey, lastUsedAt: clock },
      keyVault.epoch(USER)
    )
    await restoring
    expect(openState()?.generation).toBe(2)
  })

  it("期限の確かめの途中でログアウトしても、開き直さない", async () => {
    await hold("prf")
    clock += UNLOCK_TTL_MS + 1
    await deviceKeyStore.touch(USER, clock)
    const using = keys.use(USER)
    keyVault.clear()
    await using
    expect(openState()).toBeNull()
  })

  it("読み戻しが失敗しても例外にせず、閉じたまま", async () => {
    await hold("prf")
    vi.spyOn(deviceKeyStore, "expire").mockRejectedValue(new DOMException("x", "UnknownError"))
    await expect(reopen()).resolves.toBeUndefined()
    expect(openState()).toBeNull()
  })

  it("使った時刻を書けなくても、期限内の鍵は閉じない", async () => {
    await hold("prf")
    vi.spyOn(deviceKeyStore, "touch").mockRejectedValue(new Error("x"))
    clock += TOUCH_INTERVAL_MS
    await keys.use(USER)
    expect(keys.currentKey(USER)).not.toBeNull()
  })

  it("包みの写しの読み書きが失敗しても例外にしない", async () => {
    await hold("prf")
    vi.spyOn(deviceKeyStore, "writeKeySet").mockRejectedValue(new Error("x"))
    vi.spyOn(deviceKeyStore, "readKeySet").mockRejectedValue(new Error("x"))
    await expect(keys.rememberKeySet(USER, 1, copy(1))).resolves.toBeUndefined()
    expect(await keys.readKeySet(USER)).toBeNull()
  })

  it("古い世代の読み込み結果が後から届いても、新しい世代の鍵は捨てない", async () => {
    await hold("prf", 2)
    await keys.rememberKeySet(USER, 1, copy(1))
    expect(openState()?.generation).toBe(2)
    expect((await deviceKeyStore.read(USER))?.generation).toBe(2)
  })

  it("メモリにだけ前の世代の鍵があるとき（置けない端末）も、世代が上がれば閉じる", async () => {
    vi.spyOn(deviceKeyStore, "write").mockRejectedValue(new Error("x"))
    await hold("prf", 1)
    await keys.rememberKeySet(USER, 2, null)
    expect(openState()).toBeNull()
  })

  it("版 10 の DB しかない起動でも、読み戻しは例外にならず、行を消さない", async () => {
    const old = new Dexie(userDbName(USER))
    old.version(10).stores({ items: "id" })
    await old.table("items").put({ id: "i1", name: "牛乳" })
    old.close()
    await reopen()
    expect(await keys.readKeySet(USER)).toBeNull()
    expect(await getUserDb(USER).items.count()).toBe(1)
  })
})
