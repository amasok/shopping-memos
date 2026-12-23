// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ShoppingMemosDB } from "@/lib/db"
import { deleteUserDb, getUserDb } from "@/lib/db/userDb"
import type { MergeInput } from "@/lib/merge/mergePayload"
import { createFakeGroupServer } from "@/modules/e2ee/application/client/__tests__/fakeGroupServer"
import { createGroupKeyring } from "@/modules/e2ee/application/client/groupKeyring"
import { openRecord } from "@/modules/e2ee/application/client/recordCipher"
import {
  generateGroupKey,
  openSelfWrap,
  toBase64Url,
  verifyMemberProof,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import { createGroupKeyStore } from "@/modules/e2ee/infrastructure/groupKeyStore"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { createDeviceKeys, groupValue } from "@/test/groupKeyDevice"
import { readGroupKeyResetCopy, rewrapGroupKeys, saveGroupKeyResetCopy, type RewrapApi } from "../groupKeyResetCopy"
import { requestResetWithCopy, resolveResetCopy, readResetCopyView, restoreResetCopy, retirePersonalData, settleResetCopyWithin } from "../resetCopy"

/** 作り直しと、グループの鍵・消えたグループの行（#300 の D6） */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "22222222-2222-4222-8222-222222222222"
const GONE = "33333333-3333-4333-8333-333333333333"
const ITEM = "00000000-0000-4000-8000-000000000001"
const TIME = new Date("2026-12-23T10:00:00.000Z")
const resetAt = new Date("2026-12-30T10:00:00.000Z")

let db: ShoppingMemosDB

const status = (generation: number, resetExecuteAfter: Date | null) => ({
  getKeySet: vi.fn(async () => ({ generation, resetExecuteAfter })),
})

/** メンバーのグループと消えたグループの鍵の写しがある端末 */
async function setup() {
  const device = await createDeviceKeys(USER, 1)
  const oldKey: ValueKey = { version: 1, key: device.dataKey }
  const server = createFakeGroupServer(device)
  const [key, goneKey] = [generateGroupKey(GROUP, 1), generateGroupKey(GONE, 1)]
  await server.putKey(key, "self")
  await server.putKey(goneKey, "self")
  const keyring = createGroupKeyring({
    userId: USER, api: server.api, keys: { currentKey: () => oldKey }, store: createGroupKeyStore(async () => db),
  })
  await keyring.load()
  await keyring.observe(...server.pulled())
  await keyring.refresh()
  server.groups.get(GONE)!.isMember = false
  await keyring.observe(...server.pulled())
  await db.items.add({
    id: ITEM, name: await groupValue(goneKey, { table: "items", column: "name", rowId: ITEM }, "米"),
    quantity: 1, tagIds: [], createdAt: TIME, updatedAt: TIME,
  })
  const request = () =>
    requestResetWithCopy(
      USER, { key: oldKey, withoutCopy: false, request: async () => {}, isRefused: () => false }, status(1, resetAt)
    )
  return { oldKey, key, request }
}

/** 作り直した後のサーバーの役 */
async function afterReset() {
  const device = await createDeviceKeys(USER, 2)
  const identity = {
    generation: 2, publicKey: device.identity.publicKey, wrappedPrivateKey: device.identity.wrappedPrivateKey,
  }
  const api = {
    listMyWraps: vi.fn<RewrapApi["listMyWraps"]>(async () => ({ identity, groups: [] })),
    rewrapAfterReset: vi.fn<RewrapApi["rewrapAfterReset"]>(async () => {}),
  }
  return { device, newKey: { version: 2, key: device.dataKey } as ValueKey, api }
}
const rawStore = async () => JSON.stringify(await db.keyStore.toArray())

beforeEach(() => {
  db = getUserDb(USER)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await deleteUserDb(USER)
})

describe("作り直しの写しと消えたグループ", () => {
  // Scenario: 作り直しの写しに、消えたグループの行も入る
  it.each([
    ["申し込んだ端末", true],
    ["ほかの端末で作り直された端末", false],
  ])("%s では、消えたグループの「米」が、書き戻しの後も読める", async (_, requested) => {
    const { oldKey, request } = await setup()
    if (requested) await request()
    await retirePersonalData(db, USER, 2, oldKey)
    expect(await db.items.count()).toBe(0)

    const { newKey } = await afterReset()
    if (!requested) await resolveResetCopy(USER, (await readResetCopyView(USER))!, "restore")
    const received: MergeInput[] = []
    await restoreResetCopy(db, USER, newKey, true, {
      ...status(2, null),
      getTags: async () => [],
      merge: async (data) => {
        received.push(data)
        return { mergeResult: { notImportedCount: 0 }, idMappings: [] }
      },
    })
    expect(received[0].items).toHaveLength(1)
    expect(received[0].items[0].name).toMatch(/^e1\.p2\./)
    expect(await openRecord(newKey, "items", ITEM, { ...received[0].items[0] }, true)).toMatchObject({ name: "米" })
  })
})

describe("作り直しと、グループの今の鍵", () => {
  const saved = async () => (await readGroupKeyResetCopy(db)) !== null

  it("申し込みで写し、作り直しの後に新しい鍵で包み直してサーバーに置き、写しを消す", async () => {
    const { oldKey, key, request } = await setup()
    await request()
    const copy = (await readGroupKeyResetCopy(db))!
    expect(copy.key.extractable).toBe(false)
    expect(await rawStore()).not.toContain(toBase64Url(key.raw))
    await retirePersonalData(db, USER, 2, oldKey)

    const { device, newKey, api } = await afterReset()
    await rewrapGroupKeys(db, USER, newKey, api)
    expect(api.rewrapAfterReset).toHaveBeenCalledTimes(1)
    const [input] = api.rewrapAfterReset.mock.calls[0]
    expect(input).toMatchObject({ groupId: GROUP, keyId: key.keyId, publicKey: device.identity.publicKey })
    const opened = await openSelfWrap(device.dataKey, USER, key, input.selfWrapped)
    expect(opened.raw).toEqual(key.raw)
    expect(await verifyMemberProof(key, USER, device.identity.publicKey, input.memberProof)).toBe(true)
    expect(await saved()).toBe(false)
  })

  it("申し込みが取り消されたら写しを消す", async () => {
    const { request } = await setup()
    await request()
    expect(await saved()).toBe(true)
    // 申し込みの直後は、申し込みの途中かもしれないので残す
    await settleResetCopyWithin(USER, status(1, null))
    expect(await saved()).toBe(true)
    const later = Date.now() + 60 * 60 * 1000
    vi.spyOn(Date, "now").mockReturnValue(later)
    await settleResetCopyWithin(USER, status(1, null))
    expect(await saved()).toBe(false)
  })

  it("公開鍵の登録がまだ・通信の失敗なら写しを残し、次にやり直せる", async () => {
    const { oldKey } = await setup()
    await saveGroupKeyResetCopy(db, USER, oldKey, true)
    const { newKey, api } = await afterReset()
    api.listMyWraps.mockResolvedValueOnce({ identity: null, groups: [] })
    await rewrapGroupKeys(db, USER, newKey, api)
    expect([api.rewrapAfterReset.mock.calls.length, await saved()]).toEqual([0, true])
    api.rewrapAfterReset.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await expect(rewrapGroupKeys(db, USER, newKey, api)).rejects.toThrow("Failed to fetch")
    expect(await saved()).toBe(true)
    await rewrapGroupKeys(db, USER, newKey, api)
    expect(await saved()).toBe(false)
  })

  it.each([E2EE_ERRORS.groupNotMember, E2EE_ERRORS.groupKeyOutdated])("%s で断られたら諦めて写しを消す", async (message) => {
    const { oldKey } = await setup()
    await saveGroupKeyResetCopy(db, USER, oldKey, true)
    const { newKey, api } = await afterReset()
    api.rewrapAfterReset.mockRejectedValueOnce(new Error(message))
    await rewrapGroupKeys(db, USER, newKey, api)
    expect(await saved()).toBe(false)
  })

  it("作り直す前（同じ世代）には送らない", async () => {
    const { oldKey } = await setup()
    await saveGroupKeyResetCopy(db, USER, oldKey, true)
    const { api } = await afterReset()
    await rewrapGroupKeys(db, USER, oldKey, api)
    expect(api.listMyWraps).not.toHaveBeenCalled()
    expect(await saved()).toBe(true)
  })
})
