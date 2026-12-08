import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto"

/**
 * テスト用のソフトウェアの認証器（#61 A5 3.2。design の D9）
 *
 * WebAuthn の登録の応答（attestation "none"）と認証の応答を、P-256 の鍵で組み立てる。
 * @simplewebauthn/server の verifyRegistrationResponse・verifyAuthenticationResponse が受け付ける形にする。
 * uv: false にすると、利用者の確認（UV）のフラグのない応答になる
 */

const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_AT = 0x40

function b64url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64url")
}

// --- 最小の CBOR（正の整数・負の整数・バイト列・文字列・マップだけ） ---
function cborHead(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n])
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n])
  if (n < 0x10000) {
    const b = Buffer.alloc(3)
    b[0] = (major << 5) | 25
    b.writeUInt16BE(n, 1)
    return b
  }
  const b = Buffer.alloc(5)
  b[0] = (major << 5) | 26
  b.writeUInt32BE(n, 1)
  return b
}

type Cbor = number | string | Buffer | Map<number | string, Cbor>

function cbor(value: Cbor): Buffer {
  if (typeof value === "number") return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value)
  if (typeof value === "string") {
    const s = Buffer.from(value, "utf8")
    return Buffer.concat([cborHead(3, s.length), s])
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value])
  const parts: Buffer[] = [cborHead(5, value.size)]
  for (const [k, v] of value) parts.push(cbor(k), cbor(v))
  return Buffer.concat(parts)
}

function coseKey(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string }
  return cbor(
    new Map<number, Cbor>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x, "base64url")],
      [-3, Buffer.from(jwk.y, "base64url")],
    ])
  )
}

function rpIdHash(rpID: string): Buffer {
  return createHash("sha256").update(rpID).digest()
}

function counterBytes(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n, 0)
  return b
}

export interface SoftAuthenticator {
  credentialId: string
  /** 登録の応答（verify-registration の body.response） */
  register(input: { challenge: string; origin: string; rpID: string; uv?: boolean }): Record<string, unknown>
  /** 認証の応答（verify-authentication の body.response） */
  authenticate(input: { challenge: string; origin: string; rpID: string; uv?: boolean }): Record<string, unknown>
}

export function createSoftAuthenticator(): SoftAuthenticator {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const credId = randomBytes(32)
  const credentialId = b64url(credId)
  let counter = 0

  return {
    credentialId,
    register({ challenge, origin, rpID, uv = true }) {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false }))
      const credLen = Buffer.alloc(2)
      credLen.writeUInt16BE(credId.length, 0)
      const authData = Buffer.concat([
        rpIdHash(rpID),
        Buffer.from([FLAG_UP | FLAG_AT | (uv ? FLAG_UV : 0)]),
        counterBytes(counter),
        Buffer.alloc(16), // aaguid
        credLen,
        credId,
        coseKey(publicKey),
      ])
      const attestationObject = cbor(
        new Map<string, Cbor>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ])
      )
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: b64url(clientDataJSON),
          attestationObject: b64url(attestationObject),
          transports: ["internal"],
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      }
    },
    authenticate({ challenge, origin, rpID, uv = true }) {
      counter += 1
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }))
      const authenticatorData = Buffer.concat([
        rpIdHash(rpID),
        Buffer.from([FLAG_UP | (uv ? FLAG_UV : 0)]),
        counterBytes(counter),
      ])
      const signature = sign(
        "sha256",
        Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]),
        privateKey
      )
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: b64url(clientDataJSON),
          authenticatorData: b64url(authenticatorData),
          signature: b64url(signature),
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      }
    },
  }
}
