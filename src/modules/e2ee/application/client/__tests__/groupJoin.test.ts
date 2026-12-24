// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { generateGroupKey } from "../../../domain/crypto"
import { createGroupKeyring } from "../groupKeyring"
import { createFakeGroupServer, createMemoryStore } from "./fakeGroupServer"

/** 参加の申し込みが承認されて届く鍵を、この端末から申し込んだときだけ、1 回だけ受け取る（#300 の D1 の 5） */
const USER = "user-1"
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const OTHER = "0b8f1c1e-0000-4000-8000-000000000002"
const INVITE = "0b8f1c1e-0000-4000-8000-0000000000a1"
const INVITE_2 = "0b8f1c1e-0000-4000-8000-0000000000a2"

let device: TestDevice
let server: ReturnType<typeof createFakeGroupServer>
let memory: ReturnType<typeof createMemoryStore>
let keyring: ReturnType<typeof createGroupKeyring>
let vault: { key: { version: number; key: CryptoKey } | null }

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  server = createFakeGroupServer(device)
  memory = createMemoryStore()
  vault = { key: { version: 1, key: device.dataKey } }
  keyring = createGroupKeyring({
    userId: USER, api: server.api, keys: { currentKey: () => vault.key }, store: memory.store,
  })
})

async function sync(): Promise<void> {
  await keyring.observe(...server.pulled())
  await keyring.refresh()
}

const requests = () => memory.state.copies.joinRequests ?? []
const holds = (groupId: string) => keyring.getView().currentKey(groupId) !== null

/** 招待が届いていて、申し込む */
async function request(inviteId = INVITE): Promise<void> {
  server.state.invites.push(inviteId)
  await keyring.noteJoinRequest(inviteId)
  await sync()
}
const removeInvite = (inviteId = INVITE) => {
  server.state.invites = server.state.invites.filter((id) => id !== inviteId)
}
/** 承認される。招待は消え、公開鍵で包んだ鍵が届く */
async function approve(groupId = GROUP, version = 3, inviteId = INVITE) {
  const key = generateGroupKey(groupId, version)
  removeInvite(inviteId)
  await server.putKey(key, "sealed", version > 1 ? generateGroupKey(groupId, version - 1) : undefined)
  return key
}

describe("参加の申し込みの承認で届く鍵", () => {
  it("この端末から申し込んでいれば受け取り、本人の包みにして置き、申し込みの記録を消す", async () => {
    await request()
    const key = await approve()
    await sync()
    expect(keyring.getView().currentKey(GROUP)?.keyId).toBe(key.keyId)
    expect(server.api.saveSelfWrap).toHaveBeenCalledWith(expect.objectContaining({ groupId: GROUP, keyId: key.keyId }))
    expect(requests()).toEqual([])
  })

  it("申し込んでいなければ受け取らない", async () => {
    await approve()
    await sync()
    expect(holds(GROUP)).toBe(false)
    expect(server.api.listReceivedInvites).not.toHaveBeenCalled()
  })

  it("招待がまだ届いている間は、鍵が届いても受け取らない", async () => {
    await request()
    await approve(GROUP, 1, "none")
    await sync()
    expect(holds(GROUP)).toBe(false)
    expect(requests()).toHaveLength(1)
  })

  it("1 つの申し込みで受け取るのは、1 つのグループだけ", async () => {
    await request()
    await approve(GROUP)
    await approve(OTHER)
    await sync()
    await sync()
    expect([holds(GROUP), holds(OTHER)].filter(Boolean)).toHaveLength(1)
  })

  it("2 つ申し込んで、別々に承認されても、どちらも受け取る", async () => {
    await request(INVITE)
    await request(INVITE_2)
    await approve(OTHER, 2, INVITE_2)
    await sync()
    expect(holds(OTHER)).toBe(true)
    expect(requests()).toMatchObject([{ inviteId: INVITE, isSettled: false }])
    await approve(GROUP, 1, INVITE)
    await sync()
    expect(holds(GROUP)).toBe(true)
  })

  it("申し込む前から入っていた鍵待ちのグループには使わない", async () => {
    await server.putKey(generateGroupKey(OTHER, 1), "sealed")
    await sync()
    await request()
    removeInvite()
    await sync()
    expect(holds(OTHER)).toBe(false)
  })

  it("断られるか取り消されたら記録を消し、後で届いた鍵を受け取らない", async () => {
    await request()
    removeInvite()
    await sync()
    await sync()
    expect(requests()).toEqual([])
    await approve()
    await sync()
    expect(holds(GROUP)).toBe(false)
  })

  it("所属の一覧を読んだ後に承認されても、次の同期で受け取る", async () => {
    await request()
    await keyring.observe(...server.pulled())
    await approve()
    await keyring.refresh()
    expect(holds(GROUP)).toBe(false)
    await sync()
    expect(holds(GROUP)).toBe(true)
  })

  it("承認が鍵の閉じている間に届いても、開いた後に受け取る", async () => {
    await request()
    await approve()
    vault.key = null
    await keyring.load()
    await sync()
    await sync()
    expect(requests()).toHaveLength(1)
    vault.key = { version: 1, key: device.dataKey }
    await keyring.load()
    await keyring.refresh()
    expect(holds(GROUP)).toBe(true)
  })

  it("招待を確かめられなかったときは受け取らず、次の同期で受け取る", async () => {
    await request()
    await approve()
    server.api.listReceivedInvites.mockRejectedValueOnce(new Error("network"))
    await expect(sync()).rejects.toThrow("network")
    expect(holds(GROUP)).toBe(false)
    await sync()
    expect(holds(GROUP)).toBe(true)
  })

  it("抜けた後に入り直しても受け取るが、知っている版より古い鍵は受け取らない", async () => {
    const v2 = generateGroupKey(GROUP, 2)
    await server.putKey(v2, "self")
    await sync()
    server.groups.delete(GROUP)
    await sync()
    expect(memory.state.copies.groups).toMatchObject([{ hasLeft: true, knownVersion: 2 }])

    await request(INVITE)
    await approve(GROUP, 1)
    await sync()
    expect(holds(GROUP)).toBe(false)

    server.groups.delete(GROUP)
    await approve(GROUP, 3)
    await sync()
    expect(holds(GROUP)).toBe(true)
  })

  it("公開鍵の違う人あての鍵が届いても受け取らない", async () => {
    await request()
    removeInvite()
    const key = generateGroupKey(GROUP, 1)
    await server.putKey(key, "sealed")
    const other = createFakeGroupServer(await createDeviceKeys(USER))
    await other.putKey(key, "sealed")
    server.groups.set(GROUP, other.groups.get(GROUP)!)
    await sync()
    expect(holds(GROUP)).toBe(false)
  })

  it("送り直すときは前の記録のまま使う（先に承認されていたグループを、前からのグループと数えない）", async () => {
    await request()
    await approve(GROUP, 1, "none")
    await sync()
    await keyring.noteJoinRequest(INVITE)
    removeInvite()
    await sync()
    expect(holds(GROUP)).toBe(true)
  })
})

describe("承認できる申し込みの件数", () => {
  it("同期の応答の件数を、0 件のグループを除いて持ち、替わったときだけ知らせる", async () => {
    server.addPlain(GROUP)
    server.addPlain(OTHER)
    await sync()
    const listener = vi.fn()
    keyring.subscribe(listener)
    server.state.requests = { [GROUP]: 2, [OTHER]: 0 }
    await sync()
    expect([...keyring.getRequestCounts()]).toEqual([[GROUP, 2]])
    const counts = keyring.getRequestCounts()
    const view = keyring.getView()
    await sync()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(keyring.getRequestCounts()).toBe(counts)
    server.state.requests = {}
    await sync()
    expect(keyring.getRequestCounts().size).toBe(0)
    // 件数だけが替わっても、画面の値を解き直させない
    expect(keyring.getView()).toBe(view)
  })
})
