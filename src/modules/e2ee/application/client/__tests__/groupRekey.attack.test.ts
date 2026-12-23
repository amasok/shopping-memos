// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { generateGroupKey, sealGroupKey, type GroupKey } from "../../../domain/crypto"
import { requestRekey } from "../groupInvites"
import { createGroupKeyring } from "../groupKeyring"
import { createFakeGroupServer, createMemoryStore } from "./fakeGroupServer"

/** 渡し直しの申し込みの記録を使って、偽の鍵を受け取らせようとする（#300 の D1 の 5） */
const USER = "user-1"
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const OTHER = "0b8f1c1e-0000-4000-8000-000000000002"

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
const holds = () => keyring.getView().currentKey(GROUP) !== null
const ask = () => requestRekey(keyring, { requestRekey: vi.fn(async () => {}) }, GROUP)
const seal = (key: GroupKey) => sealGroupKey(key, { userId: USER, publicKey: device.identity.publicKey })

async function waiting(version = 3): Promise<GroupKey> {
  const key = generateGroupKey(GROUP, version)
  await server.putKey(key, "none")
  await sync()
  return key
}
const linkOf = (keyId: string) => server.groups.get(GROUP)!.chain.find((link) => link.keyId === keyId)!

describe("渡し直しの記録を狙う偽の鍵", () => {
  it("別のグループあてに包んだ鍵を、このグループの段に置かれても受け取らず、記録は残る", async () => {
    const key = await waiting()
    await ask()
    linkOf(key.keyId).sealed = await seal({ ...generateGroupKey(OTHER, key.version), keyId: key.keyId })
    await sync()
    expect(holds()).toBe(false)
    expect(memory.state.copies.rekeyRequests).toHaveLength(1)
  })

  it("版を偽って包んだ鍵は受け取らない", async () => {
    const key = await waiting()
    await ask()
    linkOf(key.keyId).sealed = await seal({ ...key, version: key.version + 1 })
    await sync()
    expect(holds()).toBe(false)
  })

  it("記録を 1 回使った後は、鍵を作り直して手元の鍵が開けなくなっても、2 つ目の鍵を受け取らない", async () => {
    const key = await waiting()
    await ask()
    linkOf(key.keyId).sealed = await seal(key)
    await sync()
    expect(holds()).toBe(true)

    const next = await createDeviceKeys(USER)
    vault.key = { version: 1, key: next.dataKey }
    Object.assign(device, next)
    server.state.identity = {
      generation: 1, publicKey: next.identity.publicKey, wrappedPrivateKey: next.identity.wrappedPrivateKey,
    }
    server.groups.delete(GROUP)
    const fake = generateGroupKey(GROUP, key.version + 1)
    await server.putKey(fake, "sealed")
    await keyring.load()
    await sync()
    expect(holds()).toBe(false)
  })
})
