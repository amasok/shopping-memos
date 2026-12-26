import { afterEach, describe, expect, it, vi } from "vitest"
import {
  decryptValue,
  encryptValue,
  generateAccountKey,
  generateRecoveryKey,
  hashAuthKey,
  deriveAuthKey,
  matchesRecoveryKeyEnd,
  parseRecoveryKey,
  type DataKey,
} from "../../../domain/crypto"
import type { E2eeCell } from "../../../domain/encryptedColumns"
import { ACCOUNT_SLOT, passkeySlot, RECOVERY_SLOT } from "../../../domain/repositories/KeySetRepository"
import { e2eeSetupInputSchema } from "@/shared/schemas/e2ee"
import {
  createKeySet,
  createPasskeyWrap,
  openWithPasskey,
  openWithRecoveryKey,
  type KeySetWraps,
  type PasskeyPrf,
} from "../keyOperations"
import { keyVault, PENDING_PRF_TTL_MS } from "../keyVault"
import { ensurePasskeyWrap } from "../passkeyWraps"

/** 端末での鍵の作成・解除・メモリの置き場（#299 の 2.2） */
const USER = "11111111-1111-4111-8111-111111111111"
const OTHER = "33333333-3333-4333-8333-333333333333"
const prf = (fill: number, credentialId = "AAAAAAAAAAAAAAAAAAAAAA"): PasskeyPrf => ({
  credentialId,
  output: new Uint8Array(32).fill(fill),
})

const openVault = (dataKey: DataKey) =>
  ({ userId: USER, generation: 1, method: "prf", dataKey, lastUsedAt: Date.now() }) as const

async function setup(passkeys: PasskeyPrf[] = [prf(1)]) {
  const recovery = await generateRecoveryKey()
  const {
    input,
    opened: { dataKey },
  } = await createKeySet({
    userId: USER,
    generation: 1,
    recoverySecret: recovery.secret,
    passkeys,
  })
  const keySet: KeySetWraps = {
    generation: 1,
    wraps: [
      { id: "w-r", ...RECOVERY_SLOT, targetVersion: 1, wrapped: input.recoveryWrap },
      { id: "w-a", ...ACCOUNT_SLOT, targetVersion: 1, wrapped: input.accountWrap },
      ...input.passkeyWraps.map((wrap, i) => ({
        id: `w-p${i}`,
        ...passkeySlot(wrap.credentialId),
        targetVersion: 1,
        wrapped: wrap.wrapped,
      })),
    ],
  }
  return { recovery, input, dataKey, keySet }
}

/** 2 つの鍵が同じデータの鍵か（片方で暗号化してもう片方で開ける） */
async function sameKey(a: DataKey, b: DataKey): Promise<boolean> {
  const cell: E2eeCell = { table: "items", column: "name", rowId: "22222222-2222-4222-8222-222222222222" }
  const value = await encryptValue({ version: 1, key: a }, cell, "牛乳")
  return (await decryptValue({ version: 1, key: b }, cell, value).catch(() => null)) === "牛乳"
}

afterEach(() => {
  vi.useRealTimers()
  keyVault.clear()
})

describe("鍵の組の作成と解除", () => {
  it("サーバーに送る値は決まった形で、復旧キー・PRF の値を含まない", async () => {
    const { input, recovery } = await setup()
    expect(e2eeSetupInputSchema.safeParse(input).success).toBe(true)
    const sent = JSON.stringify(input)
    expect(sent).not.toContain(recovery.text)
    expect(sent).not.toContain(Buffer.from(recovery.secret).toString("base64url"))
    expect(sent).not.toContain(Buffer.from(prf(1).output).toString("base64url"))
  })

  it("復旧キーでもパスキーでも、同じデータの鍵が開く。取り出せない鍵になる", async () => {
    const { recovery, dataKey, keySet, input } = await setup()
    const byRecovery = await openWithRecoveryKey(USER, keySet, (await parseRecoveryKey(recovery.text))!)
    const byPasskey = await openWithPasskey(USER, keySet, prf(1))
    expect(await sameKey(dataKey, byRecovery!.dataKey)).toBe(true)
    expect(await sameKey(dataKey, byPasskey!.dataKey)).toBe(true)
    expect(byPasskey!.dataKey.extractable).toBe(false)
    expect(await hashAuthKey(await deriveAuthKey(byPasskey!.accountKey, USER))).toBe(input.authKeyHash)
  })

  it("違う PRF・違う復旧キー・ほかの利用者・違う世代では開かない", async () => {
    const { recovery, keySet } = await setup()
    expect(await openWithPasskey(USER, keySet, prf(2))).toBeNull()
    expect(await openWithPasskey(USER, keySet, prf(1, "BBBBBBBBBBBBBBBBBBBBBA"))).toBeNull()
    expect(await openWithRecoveryKey(USER, keySet, (await generateRecoveryKey()).secret)).toBeNull()
    expect(await openWithRecoveryKey(OTHER, keySet, recovery.secret)).toBeNull()
    expect(await openWithRecoveryKey(USER, { ...keySet, generation: 2 }, recovery.secret)).toBeNull()
  })
})

describe("パスキーの包みを足す", () => {
  const fakeApi = (latest: (KeySetWraps & { ready: boolean }) | null = null) => ({
    addWrap: vi.fn(async () => {}),
    deleteWrap: vi.fn(async () => {}),
    getKeySet: vi.fn(async () => latest),
  })
  const refuse = (code: string) => async () => Promise.reject(new Error(code))

  it("古い包みを消した後の追加だけ失敗しても、同じ鍵の組でもう一度流せば追加できる", async () => {
    const { keySet, recovery } = await setup()
    const opened = (await openWithRecoveryKey(USER, keySet, recovery.secret))!
    const api = { ...fakeApi(), deleteWrap: vi.fn(refuse("E2EE_WRAP_NOT_FOUND")) }
    expect(await ensurePasskeyWrap(api, { userId: USER, keySet, opened, prf: prf(9) })).toBe(true)
    expect(api.addWrap).toHaveBeenCalledTimes(1)
  })

  it("前に送った包みが届いていたら、読み直して開けることを確かめ、できたものとする", async () => {
    const { keySet, recovery } = await setup()
    const opened = (await openWithRecoveryKey(USER, keySet, recovery.secret))!
    const before = { ...keySet, wraps: keySet.wraps.filter((w) => w.kind !== "passkey") }
    const api = { ...fakeApi({ ...keySet, ready: true }), addWrap: vi.fn(refuse("E2EE_WRAP_EXISTS")) }
    expect(await ensurePasskeyWrap(api, { userId: USER, keySet: before, opened, prf: prf(1) })).toBe(true)
    expect(api.deleteWrap).not.toHaveBeenCalled()
  })

  it("読み直した鍵の組の世代が変わっていたら、包みを足さない", async () => {
    const { keySet, recovery } = await setup()
    const opened = (await openWithRecoveryKey(USER, keySet, recovery.secret))!
    const before = { ...keySet, wraps: keySet.wraps.filter((w) => w.kind !== "passkey") }
    const latest = { ...keySet, generation: keySet.generation + 1, ready: true }
    const api = { ...fakeApi(latest), addWrap: vi.fn(refuse("E2EE_WRAP_EXISTS")) }
    expect(await ensurePasskeyWrap(api, { userId: USER, keySet: before, opened, prf: prf(1) })).toBe(false)
    expect(api.addWrap).toHaveBeenCalledTimes(1)
  })

  it("包みがあって開けるパスキーなら、何も送らない", async () => {
    const { keySet, recovery } = await setup()
    const opened = (await openWithRecoveryKey(USER, keySet, recovery.secret))!
    const api = fakeApi()
    expect(await ensurePasskeyWrap(api, { userId: USER, keySet, opened, prf: prf(1) })).toBe(true)
    expect(api.addWrap).not.toHaveBeenCalled()
    expect(api.deleteWrap).not.toHaveBeenCalled()
  })

  it("包みが解けないパスキーは、古い包みを消してから作り直す", async () => {
    const { keySet, recovery } = await setup()
    const opened = (await openWithRecoveryKey(USER, keySet, recovery.secret))!
    const api = fakeApi()
    expect(await ensurePasskeyWrap(api, { userId: USER, keySet, opened, prf: prf(9) })).toBe(true)
    expect(api.deleteWrap).toHaveBeenCalledWith(expect.objectContaining({ wrapId: "w-p0" }))
    expect(api.deleteWrap.mock.invocationCallOrder[0]).toBeLessThan(api.addWrap.mock.invocationCallOrder[0])
  })

  it("通信に失敗しても例外にせず false を返す", async () => {
    const { keySet, recovery } = await setup([])
    const opened = (await openWithRecoveryKey(USER, keySet, recovery.secret))!
    const api = { ...fakeApi(), addWrap: vi.fn(async () => Promise.reject(new Error("x"))) }
    expect(await ensurePasskeyWrap(api, { userId: USER, keySet, opened, prf: prf(1) })).toBe(false)
  })
})

describe("メモリの置き場", () => {
  it("使わなかった PRF の値は 10 分で消し、中身も 0 にする", () => {
    vi.useFakeTimers()
    const value = prf(5)
    keyVault.addPendingPrf(value)
    vi.advanceTimersByTime(PENDING_PRF_TTL_MS - 1)
    expect(keyVault.getSnapshot().pendingPrfs).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(keyVault.getSnapshot().pendingPrfs).toHaveLength(0)
    expect(value.output.every((b) => b === 0)).toBe(true)
  })

  it("メモリの置き場からは、端末の保存場所に何も書かない。clear で鍵も PRF の値も捨てる", async () => {
    localStorage.clear()
    sessionStorage.clear()
    const { dataKey } = await setup()
    keyVault.addPendingPrf(prf(5))
    keyVault.setOpen(openVault(dataKey), keyVault.epoch(USER))
    expect(keyVault.getSnapshot().open).not.toBeNull()
    expect(localStorage).toHaveLength(0)
    expect(sessionStorage).toHaveLength(0)
    keyVault.clear()
    expect(keyVault.getSnapshot()).toEqual({ open: null, pendingPrfs: [] })
  })
})

describe("使っている途中で捨てたとき", () => {
  it("受け取った PRF の値は、期限や clear では消えない", () => {
    vi.useFakeTimers()
    const value = prf(5)
    keyVault.addPendingPrf(value)
    expect(keyVault.takePendingPrfs()).toEqual([value])
    vi.advanceTimersByTime(PENDING_PRF_TTL_MS)
    keyVault.clear()
    expect(value.output).toEqual(new Uint8Array(32).fill(5))
  })

  it("0 で消した PRF の値では、包みを作らない", async () => {
    const accountKey = generateAccountKey()
    await expect(createPasskeyWrap({ userId: USER, generation: 1, accountKey, prf: prf(0) })).rejects.toThrow()
  })

  it("開いている途中でログアウトしたら、前のユーザーの鍵を持たない", async () => {
    const { dataKey } = await setup()
    const startedAt = keyVault.epoch(USER)
    keyVault.clear()
    keyVault.setOpen(openVault(dataKey), startedAt)
    expect(keyVault.getSnapshot().open).toBeNull()
  })
})

describe("復旧キーの最後の 4 文字の確かめ", () => {
  const KEY = "ABCD-EFGH-JKMN-PQRS-TVWX-Y01Z"
  it.each(["Y01Z", "y01z", " y0-1z ", "ＹＯＩＺ", "yolz"])("%s は通る", (input) => {
    expect(matchesRecoveryKeyEnd(input, KEY)).toBe(true)
  })
  it.each(["", "01Z", "XY01Z", "ABCD", "Y01A", KEY])("「%s」は通らない", (input) => {
    expect(matchesRecoveryKeyEnd(input, KEY)).toBe(false)
  })
})
