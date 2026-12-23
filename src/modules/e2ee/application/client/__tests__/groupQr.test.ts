// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createDeviceKeys, groupValue, type TestDevice } from "@/test/groupKeyDevice"
import {
  deriveQrLookupValue,
  generateGroupKey,
  generateQrSecret,
  hashSecretValue,
  openSelfWrap,
  parseQrInvite,
  verifyMemberProof,
  wrapForQr,
  wrapPreviousKey,
  type GroupKey,
} from "../../../domain/crypto"
import { UNREADABLE_TEXT } from "../../../domain/encryptedColumns"
import { GroupKeyWaitingError } from "../groupKeyring"
import { createQrInvite, openScannedQr, QrUnusableError } from "../groupQr"

/** QR コードの招待の、端末の側（#300 の 2.6） */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"

let device: TestDevice
let key: GroupKey
const keyringOf = (current: GroupKey | null) => ({
  withCurrentKey: async <T>(_: string, work: (key: GroupKey, own: never) => Promise<T>) =>
    current && work(current, undefined as never),
})

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  key = generateGroupKey(GROUP, 1)
})

describe("createQrInvite", () => {
  it("QR の文字列の秘密で、包みとハッシュが作られている。秘密は送らない", async () => {
    const createQr = vi.fn(async (input: unknown) => ({ id: "qr-1", input }))
    const { id, text } = await createQrInvite(keyringOf(key), { createQr }, GROUP)
    expect(id).toBe("qr-1")
    const secret = parseQrInvite(text)!
    const [input] = createQr.mock.calls[0]
    expect(input).toMatchObject({
      groupId: GROUP, keyId: key.keyId, lookupHash: await hashSecretValue(await deriveQrLookupValue(secret)),
    })
    const sent = JSON.stringify(input)
    expect(sent).not.toContain(text.split(":").at(-1))
    expect(sent).not.toContain(await deriveQrLookupValue(secret))
  })

  it("鍵がなければ、送らない", async () => {
    const createQr = vi.fn()
    await expect(createQrInvite(keyringOf(null), { createQr }, GROUP)).rejects.toThrow(GroupKeyWaitingError)
    expect(createQr).not.toHaveBeenCalled()
  })
})

describe("openScannedQr", () => {
  const me = () => ({ userId: USER, own: { version: 1, key: device.dataKey }, identity: device.identity })
  async function scan(over: Record<string, unknown> = {}, current = key) {
    const secret = generateQrSecret()
    const openQr = vi.fn(async (input: { lookupValue: string }) => {
      void input
      return {
        groupId: GROUP,
        name: await groupValue(current, { table: "groups", column: "name", rowId: GROUP }, "家族"),
        keyId: current.keyId,
        wrapped: await wrapForQr(secret.slice(), current),
        chain: [{ keyId: current.keyId, version: current.version, previousWrapped: null as string | null }],
        ...over,
      }
    })
    const joinByQr = vi.fn(async (input: unknown) => void input)
    return { openQr, joinByQr, secret }
  }

  it("名前を解き、参加では本人の鍵で包み直したものと証しを送る。読んだ秘密は 0 で消す", async () => {
    const { openQr, joinByQr, secret } = await scan()
    const lookupValue = await deriveQrLookupValue(secret)
    const group = await openScannedQr({ openQr, joinByQr }, me(), secret)
    expect(group).toMatchObject({ groupId: GROUP, name: "家族" })
    expect(openQr).toHaveBeenCalledWith({ lookupValue })
    expect(secret.every((byte) => byte === 0)).toBe(true)
    expect(joinByQr).not.toHaveBeenCalled()

    await group.join()
    const input = joinByQr.mock.calls[0][0] as { selfWrapped: string; memberProof: string }
    expect(input).toMatchObject({
      lookupValue, identityProof: device.identity.proof, publicKey: device.identity.publicKey,
    })
    expect((await openSelfWrap(device.dataKey, USER, key, input.selfWrapped)).raw).toEqual(key.raw)
    expect(await verifyMemberProof(key, USER, device.identity.publicKey, input.memberProof)).toBe(true)
  })

  it("前の版の鍵で書かれた名前も、鎖をたどって解く", async () => {
    const next = generateGroupKey(GROUP, 2)
    const { openQr, joinByQr, secret } = await scan(
      {
        name: await groupValue(key, { table: "groups", column: "name", rowId: GROUP }, "前の名前"),
        chain: [
          { keyId: key.keyId, version: 1, previousWrapped: null },
          { keyId: next.keyId, version: 2, previousWrapped: await wrapPreviousKey(next, key) },
        ],
      },
      next
    )
    expect((await openScannedQr({ openQr, joinByQr }, me(), secret)).name).toBe("前の名前")
  })

  it.each([
    ["まだ平文の名前", async () => ({ name: "家族" }), "家族"],
    ["知らない鍵の名前", async () => ({
      name: await groupValue(generateGroupKey(GROUP, 1), { table: "groups", column: "name", rowId: GROUP }, "偽"),
    }), UNREADABLE_TEXT],
    ["形の違う暗号文", async () => ({ name: "e1.p1.xxxx" }), UNREADABLE_TEXT],
  ])("%s", async (_, over, shown) => {
    const { openQr, joinByQr, secret } = await scan(await over())
    expect((await openScannedQr({ openQr, joinByQr }, me(), secret)).name).toBe(shown)
  })

  it.each([
    ["S で解けない鍵の包み", async () => ({ wrapped: await wrapForQr(generateQrSecret(), key) })],
    ["ほかのグループの包み", async () => ({ groupId: "0b8f1c1e-0000-4000-8000-000000000002" })],
    ["壊れた包み", async () => ({ wrapped: "AAAA" })],
    ["今の鍵のない鎖", async () => ({ chain: [] })],
  ])("サーバーが%sを返したら、使えない QR として、参加させない", async (_, over) => {
    const { openQr, joinByQr, secret } = await scan(await over())
    await expect(openScannedQr({ openQr, joinByQr }, me(), secret)).rejects.toThrow(QrUnusableError)
    expect(joinByQr).not.toHaveBeenCalled()
    expect(secret.every((byte) => byte === 0)).toBe(true)
  })

  it("サーバーに断られても、読んだ秘密は 0 で消す", async () => {
    const { joinByQr, secret } = await scan()
    const openQr = vi.fn().mockRejectedValue(new Error("E2EE_GROUP_QR_INVALID"))
    await expect(openScannedQr({ openQr, joinByQr }, me(), secret)).rejects.toThrow("E2EE_GROUP_QR_INVALID")
    expect(secret.every((byte) => byte === 0)).toBe(true)
  })
})
