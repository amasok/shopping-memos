// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  generateDataKey,
  generateGroupKey,
  importAesKey,
  importGroupValueKey,
  openChain,
  openPreviousKey,
  wrapForSelf,
  wrapPreviousKey,
} from ".."

/** グループの鍵を開く途中の値を残さないこと（#428。サーバーも要求の間だけ開くため） */
const GROUP = "33333333-3333-4333-8333-333333333333"
const isZero = (bytes: Uint8Array) => bytes.every((byte) => byte === 0)

/** AES の鍵にするために渡された、生のバイト列（写しではなく、渡された物そのもの） */
function watchImports() {
  const spy = vi.spyOn(crypto.subtle, "importKey")
  return () => spy.mock.calls.filter(([, , algorithm]) => algorithm === "AES-GCM").map(([, raw]) => raw as unknown as Uint8Array)
}

afterEach(() => vi.restoreAllMocks())

describe("導いた鍵の後始末", () => {
  it("値の鍵と、前の版を包む鍵の元のバイト列は、使ったら 0 で消す", async () => {
    const [first, second] = [generateGroupKey(GROUP, 1), generateGroupKey(GROUP, 2)]
    const imported = watchImports()
    await importGroupValueKey(first)
    const wrapped = await wrapPreviousKey(second, first)
    await openPreviousKey(second, { keyId: first.keyId, wrapped })
    expect(imported()).toHaveLength(3)
    expect(imported().every(isZero)).toBe(true)
    // 渡した鍵そのものは消さない
    expect(isZero(first.raw)).toBe(false)
  })

  it("鍵にできなくても消す", async () => {
    const real = crypto.subtle.importKey.bind(crypto.subtle) as (...args: unknown[]) => Promise<CryptoKey>
    const imported = watchImports()
    vi.mocked(crypto.subtle.importKey).mockImplementation(((...args: unknown[]) =>
      args[2] === "AES-GCM" ? Promise.reject(new Error("失敗")) : real(...args)) as never)
    await expect(importGroupValueKey(generateGroupKey(GROUP, 1))).rejects.toThrow("失敗")
    expect(imported()).toHaveLength(1)
    expect(imported().every(isZero)).toBe(true)
  })
})

describe("openChain", () => {
  it("途中で思わぬ失敗があれば、そこまでに開いた鍵を 0 で消してから投げる", async () => {
    const dataKey = await importAesKey(generateDataKey())
    const [first, second] = [generateGroupKey(GROUP, 1), generateGroupKey(GROUP, 2)]
    const chain = [
      { keyId: second.keyId, version: 2, previousWrapped: null, selfWrapped: await wrapForSelf(dataKey, "me", second) },
      {
        keyId: first.keyId,
        version: 1,
        previousWrapped: null,
        get selfWrapped(): string {
          throw new Error("失敗")
        },
      },
    ]
    const decrypted: Uint8Array[] = []
    const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      const plain = await realDecrypt(...args)
      decrypted.push(new Uint8Array(plain))
      return plain
    })
    await expect(openChain(dataKey, "me", GROUP, chain)).rejects.toThrow("失敗")
    expect(decrypted).toHaveLength(1)
    expect(decrypted.every(isZero)).toBe(true)
  })
})
