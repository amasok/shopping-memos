// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { serverError } from "@/test/trpcErrors"
import { generateGroupKey, sealGroupKey, type GroupKey } from "../../../domain/crypto"
import { JOIN_REQUEST_TTL_MS } from "../../../domain/groupInvite"
import { IdentityNotReadyError, requestRekey } from "../groupInvites"
import { createGroupKeyring } from "../groupKeyring"
import { createFakeGroupServer, createMemoryStore } from "./fakeGroupServer"

/** 渡し直しで届く鍵を、この端末から申し込んだときだけ、1 回だけ受け取る（#300 の D1 の 5 と D6） */
const USER = "user-1"
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const OTHER = "0b8f1c1e-0000-4000-8000-000000000002"

let device: TestDevice
let server: ReturnType<typeof createFakeGroupServer>
let memory: ReturnType<typeof createMemoryStore>
let keyring: ReturnType<typeof createGroupKeyring>
let vault: { key: { version: number; key: CryptoKey } | null }
let now: number
const send = vi.fn<Parameters<typeof requestRekey>[1]["requestRekey"]>()

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  server = createFakeGroupServer(device)
  memory = createMemoryStore()
  vault = { key: { version: 1, key: device.dataKey } }
  now = 1_000
  send.mockReset().mockResolvedValue(undefined)
  keyring = createGroupKeyring({
    userId: USER, api: server.api, keys: { currentKey: () => vault.key }, store: memory.store, now: () => now,
  })
})

async function sync(): Promise<void> {
  await keyring.observe(...server.pulled())
  await keyring.refresh()
}
const requests = () => memory.state.copies.rekeyRequests ?? []
const holds = (groupId = GROUP) => keyring.getView().currentKey(groupId) !== null
const requestedAt = () => keyring.rekeyRequestedAt(GROUP, device.identity.publicKey)
const ask = (groupId = GROUP) => requestRekey(keyring, { requestRekey: send }, groupId)

/** 今の鍵の包みがない（鍵待ちの）グループのメンバー */
async function waiting(version = 3, groupId = GROUP): Promise<GroupKey> {
  const key = generateGroupKey(groupId, version)
  await server.putKey(key, "none")
  await sync()
  return key
}
/** 承認される。サーバーは包みを sealed に置き換える */
async function approve(key: GroupKey) {
  const link = server.groups.get(key.groupId)!.chain.find(({ keyId }) => keyId === key.keyId)!
  link.sealed = await sealGroupKey(key, { userId: USER, publicKey: device.identity.publicKey })
  link.selfWrapped = null
}

describe("渡し直しで届く鍵", () => {
  it("この端末から申し込んでいれば受け取り、本人の包みにして置き、記録を消す", async () => {
    const key = await waiting()
    await ask()
    expect(send).toHaveBeenCalledWith({
      groupId: GROUP, identityProof: device.identity.proof, publicKey: device.identity.publicKey,
    })
    expect(await requestedAt()).toBe(now)
    await sync()
    expect(holds()).toBe(false)
    await approve(key)
    await sync()
    expect(keyring.getView().currentKey(GROUP)?.keyId).toBe(key.keyId)
    expect(server.api.saveSelfWrap).toHaveBeenCalledWith(expect.objectContaining({ groupId: GROUP, keyId: key.keyId }))
    expect(requests()).toEqual([])
    expect(await requestedAt()).toBeNull()
  })

  it("申し込んでいない端末は受け取らない", async () => {
    await approve(await waiting())
    await sync()
    expect(holds()).toBe(false)
  })

  it("申し込みの前から届いていた鍵は、申し込んでも受け取らない", async () => {
    const key = await waiting()
    await approve(key)
    await ask()
    await sync()
    expect(holds()).toBe(false)
    expect(requests()).toHaveLength(1)
    await approve(key)
    await sync()
    expect(holds()).toBe(true)
  })

  it("申し込んだグループのほかには使わない", async () => {
    await waiting()
    const other = await waiting(2, OTHER)
    await ask()
    await approve(other)
    await sync()
    expect(holds(OTHER)).toBe(false)
    expect(requests()).toHaveLength(1)
  })

  it("知っている版より古い鍵は受け取らない", async () => {
    await server.putKey(generateGroupKey(GROUP, 3), "self")
    await sync()
    // 作り直しなどで、前の包みを開けなくなった
    const next = await createDeviceKeys(USER)
    vault.key = { version: 1, key: next.dataKey }
    Object.assign(device, next)
    server.state.identity = {
      generation: 1, publicKey: next.identity.publicKey, wrappedPrivateKey: next.identity.wrappedPrivateKey,
    }
    server.groups.delete(GROUP)
    const old = generateGroupKey(GROUP, 1)
    await server.putKey(old, "none")
    await keyring.load()
    await ask()
    await approve(old)
    await sync()
    expect(holds()).toBe(false)
  })

  it("申し込んだ後に公開鍵が替わっていたら受け取らない", async () => {
    const key = await waiting()
    await ask()
    const next = await createDeviceKeys(USER)
    vault.key = { version: 1, key: next.dataKey }
    server.state.identity = {
      generation: 1, publicKey: next.identity.publicKey, wrappedPrivateKey: next.identity.wrappedPrivateKey,
    }
    Object.assign(device, next)
    await keyring.load()
    await approve(key)
    await sync()
    expect(holds()).toBe(false)
  })

  it("送り直しの前に承認されていても受け取る（前の記録を使い続ける）", async () => {
    const key = await waiting()
    await ask()
    await approve(key)
    await ask()
    await sync()
    expect(holds()).toBe(true)
  })

  it("手元の鍵があるときは、申し込んでいても鎖でつながらない鍵を受け取らない", async () => {
    const held = generateGroupKey(GROUP, 1)
    await server.putKey(held, "self")
    await sync()
    const fake = generateGroupKey(GROUP, 2)
    await server.putKey(fake, "none")
    await sync()
    await ask()
    await approve(fake)
    await sync()
    expect(holds()).toBe(false)
  })

  it("手元の鍵があるときは、鎖でつながる鍵を受け取り、記録を消す", async () => {
    const held = generateGroupKey(GROUP, 1)
    await server.putKey(held, "self")
    const key = generateGroupKey(GROUP, 2)
    await server.putKey(key, "none", held)
    await sync()
    await ask()
    await approve(key)
    await sync()
    expect(holds()).toBe(true)
    expect(requests()).toEqual([])
  })

  it("鍵の閉じている間に承認されても、開いた後に受け取る", async () => {
    const key = await waiting()
    await ask()
    await approve(key)
    const open = vault.key
    vault.key = null
    await keyring.load()
    await sync()
    expect(requests()).toHaveLength(1)
    vault.key = open
    await keyring.load()
    await keyring.refresh()
    expect(holds()).toBe(true)
  })

  it("グループを外されたら記録を消し、戻された後に届いた鍵を受け取らない", async () => {
    const key = await waiting()
    await ask()
    const group = server.groups.get(GROUP)!
    server.groups.delete(GROUP)
    await sync()
    expect(requests()).toEqual([])
    server.groups.set(GROUP, group)
    await approve(key)
    await sync()
    expect(holds()).toBe(false)
  })

  it("ほかのタブが先に記録を使っていたら、もう一度は使わない", async () => {
    const key = await waiting()
    await ask()
    await approve(key)
    const { update } = memory.store
    // 受け取る直前に、ほかのタブが記録を消した
    memory.store.update = async (change) => {
      memory.store.update = update
      memory.state.copies = { ...memory.state.copies, rekeyRequests: [] }
      return update(change)
    }
    await keyring.refresh()
    expect(holds()).toBe(false)
  })
})

describe("渡し直しの申し込み", () => {
  it("公開鍵の登録がまだなら、記録も送信もしない", async () => {
    await waiting()
    server.state.identity = null
    await expect(ask()).rejects.toBeInstanceOf(IdentityNotReadyError)
    expect(send).not.toHaveBeenCalled()
    expect(requests()).toEqual([])
  })

  it("サーバーが断ったら、送れていない申し込みの記録を残さない", async () => {
    await waiting()
    send.mockRejectedValue(serverError(E2EE_ERRORS.groupNotMember, "FORBIDDEN"))
    await expect(ask()).rejects.toThrow(E2EE_ERRORS.groupNotMember)
    expect(requests()).toEqual([])
  })

  it("届いたか分からなければ記録を残すが、申し込んだとは言わない", async () => {
    const key = await waiting()
    send.mockRejectedValue(new Error("network"))
    await expect(ask()).rejects.toThrow("network")
    expect(await requestedAt()).toBeNull()
    await approve(key)
    await sync()
    expect(holds()).toBe(true)
  })

  it("申し込み直しが断られても、前に送れた申し込みの記録は残す", async () => {
    await waiting()
    await ask()
    send.mockRejectedValue(serverError(E2EE_ERRORS.groupNotMember, "FORBIDDEN"))
    await expect(ask()).rejects.toThrow()
    expect(requests()).toHaveLength(1)
  })

  it("申し込み直すと、申し込んだ日時が替わる", async () => {
    await waiting()
    await ask()
    now = 9_000
    await ask()
    expect(await requestedAt()).toBe(9_000)
  })

  it.each([401, 429])("応答のあった断り（%s）なら、送れていない申し込みの記録を残さない", async (httpStatus) => {
    await waiting()
    send.mockRejectedValue(Object.assign(new Error("refused"), { data: { httpStatus } }))
    await expect(ask()).rejects.toThrow("refused")
    expect(requests()).toEqual([])
  })

  it("tRPC の形でない応答（手前の 403 など）は、サーバーが断ったとは数えず、記録を残す", async () => {
    await waiting()
    send.mockRejectedValue(Object.assign(new Error("Unexpected token <"), { meta: { response: { status: 403 } } }))
    await expect(ask()).rejects.toThrow()
    expect(requests()).toHaveLength(1)
  })

  it("サーバーの中の失敗（500）は、受け付けたか分からないので記録を残す", async () => {
    await waiting()
    send.mockRejectedValue(Object.assign(new Error("internal"), { data: { httpStatus: 500 } }))
    await expect(ask()).rejects.toThrow("internal")
    expect(requests()).toHaveLength(1)
  })

  it("公開鍵が替わったら、前の公開鍵の申し込みは申し込んだとは言わない", async () => {
    await waiting()
    await ask()
    const next = await createDeviceKeys(USER)
    expect(await keyring.rekeyRequestedAt(GROUP, next.identity.publicKey)).toBeNull()
    expect(await requestedAt()).toBe(now)
  })

  it("期限の切れた申し込みでは受け取らず、申し込み直した後の承認は、応答が届かなくても受け取る", async () => {
    const key = await waiting()
    await ask()
    now += JOIN_REQUEST_TTL_MS
    await approve(key)
    await sync()
    expect(holds()).toBe(false)
    send.mockRejectedValue(new Error("network"))
    await expect(ask()).rejects.toThrow("network")
    await sync()
    // 申し込み直す前に届いていた鍵は受け取らない
    expect(holds()).toBe(false)
    await approve(key)
    await sync()
    expect(holds()).toBe(true)
  })

  it("期限の直前までは受け取る", async () => {
    const key = await waiting()
    await ask()
    now += JOIN_REQUEST_TTL_MS - 1
    await approve(key)
    await sync()
    expect(holds()).toBe(true)
  })
})
