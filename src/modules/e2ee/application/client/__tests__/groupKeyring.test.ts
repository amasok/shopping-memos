// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createDeviceKeys, groupValue, type TestDevice } from "@/test/groupKeyDevice"
import { forceKind } from "@/test/forceKind"
import { serverError } from "@/test/trpcErrors"
import {
  decryptValue,
  generateDataKey,
  generateGroupKey,
  importAesKey,
  toBase64Url,
  type AccountKeyBytes,
  type ValueKey,
} from "../../../domain/crypto"
import { createGroupKeyring } from "../groupKeyring"
import { prepareIdentity, prepareIdentityInBackground } from "../identityRegistration"
import { createFakeGroupServer, createMemoryStore } from "./fakeGroupServer"

const USER = "user-1"
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const OTHER = "0b8f1c1e-0000-4000-8000-000000000002"
const CELL = { table: "items", column: "name", rowId: "item-1" } as const

let device: TestDevice
let server: ReturnType<typeof createFakeGroupServer>
let memory: ReturnType<typeof createMemoryStore>
let vault: { key: ValueKey | null }

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  server = createFakeGroupServer(device)
  memory = createMemoryStore()
  vault = { key: { version: 1, key: device.dataKey } }
})

const newKeyring = (store = memory.store) =>
  createGroupKeyring({ userId: USER, api: server.api, keys: { currentKey: () => vault.key }, store })

/** pull の応答を覚えて、合わないグループの鍵を取り直す */
async function pullAndRefresh(keyring: ReturnType<typeof newKeyring>): Promise<void> {
  await keyring.observe(...server.pulled())
  await keyring.refresh()
}

describe("createGroupKeyring", () => {
  it("本人の包みを開き、前の版の鍵も鎖で開いて、値を解ける", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    const v2 = generateGroupKey(GROUP, 2)
    await server.putKey(v1, "none")
    await server.putKey(v2, "self", v1)
    const old = await groupValue(v1, CELL, "卵")
    const keyring = newKeyring()
    await pullAndRefresh(keyring)

    const view = keyring.getView()
    expect(view.currentKey(GROUP)?.keyId).toBe(v2.keyId)
    expect(await decryptValue(view.keyOf(GROUP, v1.keyId)!, CELL, old)).toBe("卵")
    expect(view.keyOf(OTHER, v1.keyId)).toBeNull()
  })

  it("鍵が閉じるとグループの値も読めなくなる", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    await server.putKey(v1, "self")
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    const view = keyring.getView()
    expect(view.keyOf(GROUP, v1.keyId)).not.toBeNull()

    // 24 時間が過ぎた。読み直しを待たずに、渡してある面も鍵を返さなくなる
    vault.key = null
    expect(view.isReady()).toBe(false)
    expect(view.keyOf(GROUP, v1.keyId)).toBeNull()
    expect(view.currentKey(GROUP)).toBeNull()

    // 別の鍵（作り直しの後など）でも読めない
    vault.key = { version: 1, key: await importAesKey(generateDataKey()) }
    await keyring.load()
    expect(keyring.getView().keyOf(GROUP, v1.keyId)).toBeNull()

    // 開き直すと、通信しなくても読める
    server.api.getState.mockClear()
    vault.key = { version: 1, key: device.dataKey }
    await keyring.load()
    expect(keyring.getView().keyOf(GROUP, v1.keyId)).not.toBeNull()
    expect(server.api.getState).not.toHaveBeenCalled()
  })

  it("端末の写しに、鍵そのものを置かない", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    const raw = toBase64Url(v1.raw)
    await server.putKey(v1, "self")
    await pullAndRefresh(newKeyring())
    expect(memory.state.copies.groups).toHaveLength(1)
    expect(JSON.stringify(memory.state.copies)).not.toContain(raw)
  })

  it("サーバーが作った偽の鍵は受け取らない", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    await server.putKey(v1, "self")
    const keyring = newKeyring()
    await pullAndRefresh(keyring)

    const fake = generateGroupKey(GROUP, 2)
    await server.putKey(fake, "sealed", generateGroupKey(GROUP, 1))
    await pullAndRefresh(keyring)

    const view = keyring.getView()
    expect(view.keyOf(GROUP, fake.keyId)).toBeNull()
    expect(view.currentKey(GROUP)).toBeNull()
    // 前の値は読めるまま
    expect(view.keyOf(GROUP, v1.keyId)).not.toBeNull()
    expect(server.api.saveSelfWrap).not.toHaveBeenCalled()
  })

  it("持っている鍵に鎖でつながる新しい鍵は受け取り、本人の包みにして置く", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    const v2 = generateGroupKey(GROUP, 2)
    const v3 = generateGroupKey(GROUP, 3)
    await server.putKey(v1, "self")
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    await server.putKey(v2, "none", v1)
    await server.putKey(v3, "sealed", v2)
    await pullAndRefresh(keyring)

    expect(keyring.getView().currentKey(GROUP)?.keyId).toBe(v3.keyId)
    expect(keyring.getView().keyOf(GROUP, v2.keyId)).not.toBeNull()
    expect(server.api.saveSelfWrap).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: GROUP, keyId: v3.keyId, generation: 1 })
    )
  })

  it("手がかりのない端末は版 1 の鍵を信じない", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    await server.putKey(v1, "sealed")
    const keyring = newKeyring()
    await pullAndRefresh(keyring)

    expect(keyring.getView().keyOf(GROUP, v1.keyId)).toBeNull()
    expect(keyring.getView().currentKey(GROUP)).toBeNull()
    expect(keyring.getView().isPlain(GROUP)).toBe(false)
  })

  it("平文のグループとして同期したことのある端末は、最初の版 1 を受け取る", async () => {
    server.addPlain(GROUP)
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    expect(keyring.getView().isPlain(GROUP)).toBe(true)
    expect(server.api.getState).not.toHaveBeenCalled()

    const v1 = generateGroupKey(GROUP, 1)
    await server.putKey(v1, "sealed", undefined, "switching")
    await pullAndRefresh(keyring)
    expect(keyring.getView().currentKey(GROUP)?.keyId).toBe(v1.keyId)

    // 2 つ目の版 1 は、もう信じない
    const fake = generateGroupKey(GROUP, 1)
    server.groups.get(GROUP)!.chain = []
    await server.putKey(fake, "sealed")
    await pullAndRefresh(keyring)
    expect(keyring.getView().keyOf(GROUP, fake.keyId)).toBeNull()
  })

  // 切り替えの前から開いていない端末（#438 で切り替えの処理を消した後も残る）
  it("平文として同期した記録が残る端末は、次に開いたときに切り替え済みでも、版 1 の鍵を受け取って値を解ける", async () => {
    const plain = {
      groupId: GROUP, isMember: true, state: "plain" as const, plainSynced: true, knownVersion: 0,
      currentKeyId: null, rotationNeeded: false, chain: [], hasUnsavedWrap: false,
    }
    const { state, store } = createMemoryStore({ groups: [plain], isStale: false })
    const v1 = generateGroupKey(GROUP, 1)
    await server.putKey(v1, "sealed")
    const keyring = newKeyring(store)
    await keyring.load()
    await pullAndRefresh(keyring)

    const key = keyring.getView().currentKey(GROUP)
    expect(await decryptValue(key!, CELL, await groupValue(v1, CELL, "卵"))).toBe("卵")
    expect(state.copies.groups).toMatchObject([{ state: "encrypted", knownVersion: 1, currentKeyId: v1.keyId }])
    expect(server.api.saveSelfWrap).toHaveBeenCalledWith(expect.objectContaining({ groupId: GROUP, keyId: v1.keyId }))
  })

  it("平文として同期したことがあっても、版 2 から始まる鍵は受け取らない", async () => {
    server.addPlain(GROUP)
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    const v2 = generateGroupKey(GROUP, 2)
    await server.putKey(v2, "sealed", generateGroupKey(GROUP, 1))
    await pullAndRefresh(keyring)
    expect(keyring.getView().keyOf(GROUP, v2.keyId)).toBeNull()
  })

  it("暗号化したグループを、サーバーが平文だと言っても平文に戻さない", async () => {
    await server.putKey(generateGroupKey(GROUP, 1), "self")
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    server.addPlain(GROUP)
    await pullAndRefresh(keyring)
    expect(keyring.getView().isPlain(GROUP)).toBe(false)
    expect(keyring.getView().isEncrypted(GROUP)).toBe(true)
  })

  it("一度開いた版より古い鍵が今の鍵だと言われても、書くのに使わない", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    const v2 = generateGroupKey(GROUP, 2)
    await server.putKey(v1, "self")
    await server.putKey(v2, "self", v1)
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    server.groups.get(GROUP)!.currentKeyId = v1.keyId
    await pullAndRefresh(keyring)
    expect(keyring.getView().currentKey(GROUP)).toBeNull()
    expect(keyring.getView().keyOf(GROUP, v1.keyId)).not.toBeNull()
  })

  it("サーバーが鎖を減らして返しても、端末の写しは減らない", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    const v2 = generateGroupKey(GROUP, 2)
    await server.putKey(v1, "none")
    await server.putKey(v2, "self", v1)
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    server.groups.get(GROUP)!.chain = []
    await keyring.refresh([GROUP])
    expect(keyring.getView().keyOf(GROUP, v1.keyId)).not.toBeNull()
    expect(keyring.getView().currentKey(GROUP)?.keyId).toBe(v2.keyId)
  })

  it("包みをサーバーに置けなくても端末では使え、次の同期で置き直す", async () => {
    server.addPlain(GROUP)
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    const v1 = generateGroupKey(GROUP, 1)
    await server.putKey(v1, "sealed")
    server.api.saveSelfWrap.mockRejectedValueOnce(new Error("offline"))
    await expect(pullAndRefresh(keyring)).rejects.toThrow("offline")
    expect(keyring.getView().currentKey(GROUP)?.keyId).toBe(v1.keyId)

    await pullAndRefresh(keyring)
    expect(server.api.saveSelfWrap).toHaveBeenCalledTimes(2)
    await pullAndRefresh(keyring)
    expect(server.api.saveSelfWrap).toHaveBeenCalledTimes(2)
  })

  it("1 つのグループの状態を取れなくても、ほかのグループの鍵は受け取る", async () => {
    const mine = generateGroupKey(GROUP, 1)
    const others = generateGroupKey(OTHER, 1)
    await server.putKey(mine, "self")
    await server.putKey(others, "self")
    const keyring = newKeyring()
    await keyring.observe(...server.pulled())
    server.api.getState.mockRejectedValueOnce(new Error("network"))
    await expect(keyring.refresh()).rejects.toThrow("network")
    const usable = [GROUP, OTHER].filter((id) => keyring.getView().currentKey(id))
    expect(usable).toHaveLength(1)
  })

  it("消えたグループの鍵は残し、抜けたグループの写しは消す", async () => {
    const gone = generateGroupKey(GROUP, 1)
    const left = generateGroupKey(OTHER, 1)
    await server.putKey(gone, "self")
    await server.putKey(left, "self")
    const keyring = newKeyring()
    await pullAndRefresh(keyring)

    server.groups.get(GROUP)!.isMember = false
    server.groups.delete(OTHER)
    await pullAndRefresh(keyring)

    const view = keyring.getView()
    expect(view.goneKey(gone.keyId)).not.toBeNull()
    expect(view.currentKey(GROUP)).toBeNull()
    expect(view.goneKey(left.keyId)).toBeNull()
    // 抜けたグループは、包みを消して、暗号化したグループだったという記録だけを残す
    expect(memory.state.copies.groups.find(({ groupId }) => groupId === OTHER)).toMatchObject({
      isMember: false, hasLeft: true, state: "encrypted", knownVersion: 1, chain: [],
    })
    expect(view.isGone(GROUP)).toBe(true)
    expect(view.isGone(OTHER)).toBe(false)
  })

  it("所属から外してから平文のグループとして戻されても、平文とはみなさず、偽の版 1 の鍵も受け取らない", async () => {
    server.addPlain(GROUP)
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    await server.putKey(generateGroupKey(GROUP, 1), "self")
    await pullAndRefresh(keyring)
    server.groups.delete(GROUP)
    await pullAndRefresh(keyring)

    server.addPlain(GROUP)
    await pullAndRefresh(keyring)
    expect(keyring.getView().isPlain(GROUP)).toBe(false)
    await server.putKey(generateGroupKey(GROUP, 1), "sealed")
    await pullAndRefresh(keyring)
    expect(keyring.getView().currentKey(GROUP)).toBeNull()
  })

  it("同じ版に偽の段を混ぜられても、持っている鍵を失わず、後から届く本物の鍵も受け取る", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    const v2 = generateGroupKey(GROUP, 2)
    await server.putKey(v1, "none")
    await server.putKey(v2, "self", v1)
    const { chain } = server.groups.get(GROUP)!
    const empty = { previousWrapped: null, selfWrapped: null, sealed: null }
    for (const version of [2, 3]) chain.unshift({ ...empty, keyId: generateGroupKey(GROUP, version).keyId, version })
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    await keyring.refresh([GROUP])
    expect(keyring.getView().keyOf(GROUP, v1.keyId)).not.toBeNull()
    expect(keyring.getView().keyOf(GROUP, v2.keyId)).not.toBeNull()

    const v3 = generateGroupKey(GROUP, 3)
    const v4 = generateGroupKey(GROUP, 4)
    await server.putKey(v3, "none", v2)
    await server.putKey(v4, "sealed", v3)
    await pullAndRefresh(keyring)
    expect(keyring.getView().currentKey(GROUP)?.keyId).toBe(v4.keyId)
    expect(keyring.getView().keyOf(GROUP, v1.keyId)).not.toBeNull()
    // 開けなかった段は、写しに残さない
    expect(memory.state.copies.groups[0].chain.map(({ keyId }) => keyId)).toEqual([v4, v3, v2, v1].map(({ keyId }) => keyId))
  })

  it("信じなかった偽の版 2 の後でも、本物の版 2 の鍵を受け取る", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    await server.putKey(v1, "self")
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    const honest = [...server.groups.get(GROUP)!.chain]
    await server.putKey(generateGroupKey(GROUP, 2), "sealed")
    await pullAndRefresh(keyring)
    expect(keyring.getView().currentKey(GROUP)).toBeNull()

    server.groups.get(GROUP)!.chain = honest
    const real = generateGroupKey(GROUP, 2)
    await server.putKey(real, "sealed", v1)
    await pullAndRefresh(keyring)
    expect(keyring.getView().currentKey(GROUP)?.keyId).toBe(real.keyId)
  })

  it("今もあるグループの鍵は、個人の行の鍵として返さない", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    await server.putKey(v1, "self")
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    expect(keyring.getView().goneKey(v1.keyId)).toBeNull()
  })

  it("新しい端末に、消えたグループの値の行が届いたら、本人の包みを読む", async () => {
    const gone = generateGroupKey(GROUP, 1)
    await server.putKey(gone, "self")
    server.groups.get(GROUP)!.isMember = false
    const keyring = newKeyring()
    await pullAndRefresh(keyring)
    expect(server.api.listMyWraps).not.toHaveBeenCalled()

    await keyring.noteKeys([gone.keyId])
    await keyring.refresh()
    expect(keyring.getView().goneKey(gone.keyId)).not.toBeNull()
  })

  it("平文のグループだけの利用者には、鍵の API を呼ばず、画面にも知らせない", async () => {
    server.addPlain(GROUP)
    const keyring = newKeyring()
    await keyring.load()
    const listener = vi.fn()
    keyring.subscribe(listener)
    await pullAndRefresh(keyring)
    expect(server.api.getState).not.toHaveBeenCalled()
    expect(server.api.listMyWraps).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
  })

  it("状態を返さない前の版のサーバーの応答では、知らないグループを平文と決めない", async () => {
    const keyring = newKeyring()
    await keyring.observe([GROUP], undefined)
    expect(memory.state.copies.groups).toEqual([])
  })

  it("端末の DB がなくなっていても、くり返し続けない", async () => {
    await server.putKey(generateGroupKey(GROUP, 1), "self")
    const store = { read: memory.store.read, update: async () => memory.state.copies }
    await newKeyring(store).refresh([GROUP])
    expect(server.api.getState).toHaveBeenCalledTimes(1)
  })

  it("受け取っている間に鍵が閉じたら、写しに入れない", async () => {
    await server.putKey(generateGroupKey(GROUP, 1), "self")
    const keyring = newKeyring()
    await keyring.observe(...server.pulled())
    const getState = server.api.getState.getMockImplementation()!
    server.api.getState.mockImplementationOnce(async (input) => {
      const result = await getState(input)
      queueMicrotask(() => (vault.key = null))
      return result
    })
    await keyring.refresh()
    expect(memory.state.copies.groups[0].chain).toEqual([])
  })
})

describe("prepareIdentity", () => {
  const opened = () => ({
    generation: 1,
    dataKey: device.dataKey,
    accountKey: forceKind<AccountKeyBytes>(new Uint8Array(32).fill(7)),
  })

  it("登録がなければ、持っているグループの証しを付けて登録し、その後は何もしない", async () => {
    const v1 = generateGroupKey(GROUP, 1)
    await server.putKey(v1, "self")
    server.state.identity = null
    await prepareIdentity(server.api, USER, opened())
    expect(server.api.registerIdentity).toHaveBeenCalledWith(
      expect.objectContaining({
        generation: 1,
        previousPublicKey: null,
        memberProofs: [{ keyId: v1.keyId, memberProof: expect.any(String) }],
      })
    )
    await prepareIdentity(server.api, USER, opened())
    expect(server.api.registerIdentity).toHaveBeenCalledTimes(1)
  })

  it("自分の鍵で開けない公開鍵が登録されていたら、登録し直す", async () => {
    const stranger = await createDeviceKeys(USER)
    const { publicKey, wrappedPrivateKey } = stranger.identity
    server.state.identity = { generation: 1, publicKey, wrappedPrivateKey }
    await prepareIdentity(server.api, USER, opened())
    expect(server.api.registerIdentity).toHaveBeenCalledWith(expect.objectContaining({ previousPublicKey: publicKey }))
  })

  it("ほかの端末が先に登録していたら、読み直してそれを使う", async () => {
    const winner = server.state.identity
    server.state.identity = null
    server.api.registerIdentity.mockImplementationOnce(async () => {
      server.state.identity = winner
      throw serverError("E2EE_IDENTITY_CHANGED")
    })
    await prepareIdentity(server.api, USER, opened())
    expect(server.api.registerIdentity).toHaveBeenCalledTimes(1)
    expect(server.state.identity).toBe(winner)
  })

  it("裏での登録は、渡した側が鍵をすぐに消しても進み、失敗しても投げない", async () => {
    server.state.identity = null
    const keys = opened()
    const done = prepareIdentityInBackground({ groupKeys: server.api }, USER, keys)
    keys.accountKey.fill(0)
    await done
    const [{ authKey }] = server.api.registerIdentity.mock.calls[0]
    server.state.identity = null
    await prepareIdentity(server.api, USER, opened())
    expect(server.api.registerIdentity.mock.calls[1][0].authKey).toBe(authKey)

    server.api.listMyWraps.mockRejectedValueOnce(new Error("network"))
    await expect(prepareIdentityInBackground({ groupKeys: server.api }, USER, opened())).resolves.toBe(false)
  })
})
