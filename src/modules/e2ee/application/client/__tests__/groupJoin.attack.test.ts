// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import {
  formatQrInvite,
  generateGroupKey,
  generateQrSecret,
  parseQrInvite,
  wrapForQr,
} from "../../../domain/crypto"
import { createGroupKeyring } from "../groupKeyring"
import { openScannedQr, QrUnusableError } from "../groupQr"
import { createFakeGroupServer, createMemoryStore } from "./fakeGroupServer"

/** サーバーがうそをつくときの、申し込みの記録の使い方と QR の包み（#300 の 2.6） */
const USER = "user-1"
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const OTHER = "0b8f1c1e-0000-4000-8000-000000000002"
const INVITE = "0b8f1c1e-0000-4000-8000-0000000000a1"

let device: TestDevice
let server: ReturnType<typeof createFakeGroupServer>
let memory: ReturnType<typeof createMemoryStore>

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  server = createFakeGroupServer(device)
  memory = createMemoryStore()
})

const openKeyring = () =>
  createGroupKeyring({
    userId: USER,
    api: server.api,
    keys: { currentKey: () => ({ version: 1, key: device.dataKey }) },
    store: memory.store,
  })

async function sync(keyring: ReturnType<typeof openKeyring>): Promise<void> {
  await keyring.observe(...server.pulled())
  await keyring.refresh()
}
const holds = (keyring: ReturnType<typeof openKeyring>, groupId: string) => keyring.getView().currentKey(groupId) !== null

/** 申し込んで、招待がなくなる（承認されたように見える） */
async function requestAndSettle(keyring: ReturnType<typeof openKeyring>) {
  server.state.invites = [INVITE]
  await keyring.noteJoinRequest(INVITE)
  await sync(keyring)
  server.state.invites = []
}

describe("偽の鍵と、申し込みの記録", () => {
  it.each([
    ["壊れた包み", async () => "AAAA"],
    ["ほかのグループ用の包み", async () => {
      await server.putKey(generateGroupKey(OTHER, 1), "sealed")
      const sealed = server.groups.get(OTHER)!.chain[0].sealed!
      server.groups.delete(OTHER)
      return sealed
    }],
  ])("%sは受け取らず、記録を使わないので、後から届く本物は受け取る", async (_, forge) => {
    const keyring = openKeyring()
    await requestAndSettle(keyring)
    const sealed = await forge()
    const key = generateGroupKey(GROUP, 1)
    await server.putKey(key, "sealed")
    const [link] = server.groups.get(GROUP)!.chain
    const genuine = link.sealed
    link.sealed = sealed
    await sync(keyring)
    expect(holds(keyring, GROUP)).toBe(false)
    expect(server.api.saveSelfWrap).not.toHaveBeenCalled()
    expect(memory.state.copies.joinRequests).toHaveLength(1)

    link.sealed = genuine
    await sync(keyring)
    expect(holds(keyring, GROUP)).toBe(true)
    expect(memory.state.copies.joinRequests).toEqual([])
  })

  it("使った記録は、開き直しても使えず、2 つ目の偽のグループの鍵は受け取らない", async () => {
    const first = openKeyring()
    await requestAndSettle(first)
    await server.putKey(generateGroupKey(GROUP, 1), "sealed")
    await sync(first)
    expect(holds(first, GROUP)).toBe(true)

    const reopened = openKeyring()
    await reopened.load()
    await server.putKey(generateGroupKey(OTHER, 1), "sealed")
    await sync(reopened)
    await sync(reopened)
    expect(holds(reopened, OTHER)).toBe(false)
  })

  it("2 つのタブが同時に受け取っても、1 つの記録で受け取るグループは 1 つだけ", async () => {
    const [a, b] = [openKeyring(), openKeyring()]
    await requestAndSettle(a)
    await b.load()
    await server.putKey(generateGroupKey(GROUP, 1), "sealed")
    const [ids, states] = server.pulled()
    await server.putKey(generateGroupKey(OTHER, 1), "sealed")
    const [otherIds, otherStates] = server.pulled()
    // タブごとに、片方のグループだけを知っている
    await a.observe(ids, states)
    await b.observe(
      otherIds,
      otherStates.filter(({ id }) => id === OTHER)
    )
    await Promise.all([a.refresh(), b.refresh([OTHER])])
    const stored = memory.state.copies.groups.filter((copy) => copy.chain.some((link) => link.selfWrapped !== null))
    expect(stored).toHaveLength(1)
    expect(memory.state.copies.joinRequests).toEqual([])
  })
})

describe("QR の包みについてのサーバーのうそ", () => {
  it.each([
    ["鍵の版を変えた鎖", (keyId: string) => ({ chain: [{ keyId, version: 2, previousWrapped: null }] })],
    ["鍵の ID を付け替えた", () => ({
      keyId: "0b8f1c1e-0000-4000-8000-0000000000ff",
      chain: [{ keyId: "0b8f1c1e-0000-4000-8000-0000000000ff", version: 1, previousWrapped: null }],
    })],
  ])("%sら、使えない QR にして参加させない", async (_, lie) => {
    const key = generateGroupKey(GROUP, 1)
    const secret = generateQrSecret()
    const wrapped = await wrapForQr(secret, key)
    const honest = {
      groupId: GROUP,
      name: "家族",
      keyId: key.keyId,
      wrapped,
      chain: [{ keyId: key.keyId, version: 1, previousWrapped: null }],
    }
    const openQr = vi.fn(async () => Object.assign(honest, lie(key.keyId)))
    const joinByQr = vi.fn()
    const me = { userId: USER, own: { version: 1, key: device.dataKey }, identity: device.identity }
    await expect(openScannedQr({ openQr, joinByQr }, me, secret)).rejects.toThrow(QrUnusableError)
    expect(joinByQr).not.toHaveBeenCalled()
  })

  it.each([
    ["大きすぎる", `shopping-memos-join:1:${"A".repeat(100_000)}`],
    ["後ろに足した", `${formatQrInvite(generateQrSecret())}:extra`],
    ["URL の形", `https://example.com/?q=${formatQrInvite(generateQrSecret())}`],
    ["大文字にした", formatQrInvite(generateQrSecret()).toUpperCase()],
    ["base64 でない", `shopping-memos-join:1:${"<".repeat(43)}`],
  ])("%s QR の文字列は使わない", (_, text) => {
    expect(parseQrInvite(text)).toBeNull()
  })
})
