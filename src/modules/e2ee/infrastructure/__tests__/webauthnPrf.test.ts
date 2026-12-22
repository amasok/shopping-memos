import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Better Auth のクライアントは作るときに fetch を取っておくので、読み込みより先に差し替える
const fetchMock = vi.hoisted(() => {
  const mock = vi.fn()
  globalThis.fetch = mock as typeof fetch
  return mock
})
import { toBase64Url } from "../../domain/crypto"
import { evaluatePrf, readPrfOutput, registerPasskey, signInWithPasskey } from "../webauthnPrf"

/**
 * パスキーの PRF（#299 の 2.1）。Better Auth のクライアントと @simplewebauthn/browser は本物を使い、
 * ブラウザの認証器と通信だけを差し替えて、サーバーへの要求の中身を確かめる
 */
const PRF = new Uint8Array(32).fill(0xab)
const RAW_ID = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
const CREDENTIAL_ID = toBase64Url(RAW_ID)

type Request = { url: string; body: string }
let requests: Request[]
let extensionResults: unknown
let get: ReturnType<typeof vi.fn>
let create: ReturnType<typeof vi.fn>

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
const bytes = () => new Uint8Array([1, 2, 3]).buffer

beforeEach(() => {
  requests = []
  extensionResults = { prf: { results: { first: PRF.slice().buffer } } }
  const credential = (response: object) => ({
    id: CREDENTIAL_ID,
    rawId: RAW_ID.buffer,
    type: "public-key",
    authenticatorAttachment: "platform",
    response,
    getClientExtensionResults: () => extensionResults,
  })
  get = vi.fn(async () =>
    credential({ authenticatorData: bytes(), clientDataJSON: bytes(), signature: bytes(), userHandle: null })
  )
  create = vi.fn(async () =>
    credential({ attestationObject: bytes(), clientDataJSON: bytes(), getTransports: () => ["internal"] })
  )
  vi.stubGlobal("PublicKeyCredential", function PublicKeyCredential() {})
  Object.defineProperty(navigator, "credentials", { configurable: true, value: { get, create } })
  fetchMock.mockReset().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    requests.push({ url, body: String(init?.body ?? "") })
    if (url.includes("generate-authenticate-options")) {
      return json({ challenge: "AAAA", rpId: "localhost", allowCredentials: [], userVerification: "required" })
    }
    if (url.includes("generate-register-options")) {
      return json({
        challenge: "AAAA",
        rp: { name: "test", id: "localhost" },
        user: { id: "AAAA", name: "u", displayName: "u" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      })
    }
    if (url.includes("verify-authentication")) return json({ session: { id: "s1" }, user: { id: "u1" } })
    return json({ id: "p1" })
  })
})

afterEach(() => vi.unstubAllGlobals())

/** 認証器に渡した塩 */
function saltOf(mock: ReturnType<typeof vi.fn>): string {
  const options = mock.mock.calls[0][0] as {
    publicKey: { extensions: { prf: { eval: { first: Uint8Array } } } }
  }
  return Buffer.from(options.publicKey.extensions.prf.eval.first).toString("hex")
}
const EXPECTED_SALT = createHash("sha256").update("shopping-memos/e2ee/prf/v1").digest("hex")

/** どの表し方でも、PRF の値がサーバーへの要求に入っていない */
function expectNoPrfSent() {
  for (const { url, body } of requests) {
    const sent = url + body
    expect(sent).not.toContain("clientExtensionResults")
    expect(sent).not.toContain("prf")
    expect(sent).not.toContain(toBase64Url(PRF))
    expect(sent).not.toContain(Buffer.from(PRF).toString("base64"))
    expect(sent).not.toContain(Buffer.from(PRF).toString("hex"))
    expect(sent).not.toContain(Array.from(PRF).join(","))
  }
}

describe("PRF の値はサーバーに送らない", () => {
  it("ログインでは、決まった塩で PRF を求め、値は端末だけが受け取る", async () => {
    const result = await signInWithPasskey()
    expect(result).toEqual({ error: null, userId: "u1", prf: { credentialId: CREDENTIAL_ID, output: PRF } })
    expect(get).toHaveBeenCalledTimes(1)
    expect(saltOf(get)).toBe(EXPECTED_SALT)
    const verify = requests.find((r) => r.url.includes("/passkey/verify-authentication"))
    expect(verify?.body).toContain(CREDENTIAL_ID)
    expectNoPrfSent()
  })

  it("登録でも、値は端末だけが受け取る", async () => {
    const result = await registerPasskey("iPhone")
    expect(result).toEqual({ error: null, prf: { credentialId: CREDENTIAL_ID, output: PRF } })
    expect(saltOf(create)).toBe(EXPECTED_SALT)
    expect(requests.some((r) => r.url.includes("/passkey/verify-registration"))).toBe(true)
    expectNoPrfSent()
  })

  it("ログイン済みの解除では、サーバーに何も送らない", async () => {
    const result = await evaluatePrf([CREDENTIAL_ID])
    expect(result).toEqual({ status: "ok", prf: { credentialId: CREDENTIAL_ID, output: PRF } })
    expect(saltOf(get)).toBe(EXPECTED_SALT)
    const { publicKey } = get.mock.calls[0][0]
    expect(publicKey.userVerification).toBe("required")
    expect(publicKey.challenge).toHaveLength(32)
    expect(Array.from(publicKey.allowCredentials[0].id)).toEqual(Array.from(RAW_ID))
    expect(requests).toEqual([])
  })
})

describe("PRF の値が使えないとき", () => {
  it.each([
    ["拡張の結果がない", {}],
    ["enabled だけ", { prf: { enabled: true } }],
    ["31 バイト", { prf: { results: { first: new Uint8Array(31).buffer } } }],
    ["33 バイト", { prf: { results: { first: new Uint8Array(33).buffer } } }],
    ["文字列", { prf: { results: { first: "a".repeat(32) } } }],
    ["null", null],
  ])("%s なら使わない", async (_label, results) => {
    expect(readPrfOutput(results)).toBeNull()
    extensionResults = results ?? {}
    expect(await evaluatePrf([CREDENTIAL_ID])).toEqual({ status: "unsupported" })
    expect(await signInWithPasskey()).toEqual({ error: null, userId: "u1", prf: null })
  })

  it("大きいバッファの一部で返っても、その 32 バイトだけを読む", () => {
    const big = new Uint8Array(64)
    big.set(PRF, 16)
    expect(readPrfOutput({ prf: { results: { first: big.subarray(16, 48) } } })).toEqual(PRF)
  })

  it("解除を取り消したら cancelled を返し、例外にしない", async () => {
    get.mockRejectedValue(new DOMException("x", "NotAllowedError"))
    expect(await evaluatePrf([CREDENTIAL_ID])).toEqual({ status: "cancelled" })
    get.mockResolvedValue(null)
    expect(await evaluatePrf([CREDENTIAL_ID])).toEqual({ status: "cancelled" })
  })
})
