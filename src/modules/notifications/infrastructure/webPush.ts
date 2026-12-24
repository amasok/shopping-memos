import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto"
import type { Env } from "@/infrastructure/env/deployment"
import type { PushCategory } from "../domain/notificationKinds"

/**
 * Web Push の暗号（#376 の design D5）
 *
 * - 本文: RFC 8291（P-256 の ECDH と HKDF で鍵を作る）と RFC 8188 の aes128gcm。1 つのレコードで送る
 * - 送り主の証し（VAPID）: RFC 8292 の、ES256 で署名した JWT
 *
 * エラーの文言に、鍵・送り先・本文は入れない
 */

const CURVE = "prime256v1"
const PUBLIC_KEY_BYTES = 65
const PRIVATE_KEY_BYTES = 32
const AUTH_BYTES = 16
const SALT_BYTES = 16
const RECORD_SIZE = 4096
const TAG_BYTES = 16
/** 最後のレコードの、本文と詰め物の区切り（RFC 8188 の 2） */
const LAST_RECORD_DELIMITER = 0x02
/** 区分の長さを配信元に見分けさせないよう、そろえる長さ。区切りの 1 バイトを含む */
const PADDED_BYTES = 128

/** VAPID の連絡先。個人のメールアドレスは使わない */
const VAPID_SUBJECT = "https://github.com/amasok/shopping-memos"
/** JWT の期限。RFC 8292 の上限は 24 時間 */
const VAPID_LIFETIME_SEC = 12 * 60 * 60

/** 端末の鍵（ブラウザの PushSubscription の keys。base64url） */
export interface PushKeys {
  p256dh: string
  auth: string
}

export interface VapidKeys {
  /** ブラウザに渡す公開鍵（base64url。圧縮しない 65 バイト） */
  publicKey: string
  signingKey: KeyObject
}

function decodeBytes(value: string, bytes: number): Buffer | null {
  const decoded = Buffer.from(value, "base64url")
  return decoded.length === bytes && decoded.toString("base64url") === value ? decoded : null
}

/** 圧縮しない形の公開鍵（先頭が 0x04）。曲線の上にあるかは、鍵を合わせるときに確かめられる */
function decodePublicKey(value: string): Buffer | null {
  const decoded = decodeBytes(value, PUBLIC_KEY_BYTES)
  return decoded?.[0] === 0x04 ? decoded : null
}

export function isValidPushKeys({ p256dh, auth }: PushKeys): boolean {
  return decodePublicKey(p256dh) !== null && decodeBytes(auth, AUTH_BYTES) !== null
}

function hkdf(secret: Buffer, salt: Buffer, info: Buffer | string, bytes: number): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, salt, info, bytes))
}

export interface EncryptOptions {
  /** 詰め物でそろえる長さ（区切りの 1 バイトを含む） */
  paddedBytes?: number
  /** 仕様の例と比べるときだけ渡す。ふだんは毎回作る（使い回すと、同じ鍵と nonce で 2 回暗号化することになる） */
  salt?: Buffer
  senderPrivateKey?: Buffer
}

/** 端末の鍵で本文を暗号化し、aes128gcm の形（ヘッダと 1 つのレコード）にする */
export function encryptPushBody(plaintext: Buffer, keys: PushKeys, options: EncryptOptions = {}): Buffer {
  const receiverPublicKey = decodePublicKey(keys.p256dh)
  const authSecret = decodeBytes(keys.auth, AUTH_BYTES)
  if (!receiverPublicKey || !authSecret) throw new Error("端末の鍵の形が正しくありません")

  const sender = createECDH(CURVE)
  if (options.senderPrivateKey) sender.setPrivateKey(options.senderPrivateKey)
  else sender.generateKeys()
  const senderPublicKey = sender.getPublicKey()
  const sharedSecret = sender.computeSecret(receiverPublicKey)

  // RFC 8291 の 3.4
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), receiverPublicKey, senderPublicKey])
  const inputKey = hkdf(sharedSecret, authSecret, keyInfo, 32)
  const salt = options.salt ?? randomBytes(SALT_BYTES)
  const contentKey = hkdf(inputKey, salt, "Content-Encoding: aes128gcm\0", 16)
  const nonce = hkdf(inputKey, salt, "Content-Encoding: nonce\0", 12)

  const unpadded = Buffer.concat([plaintext, Buffer.of(LAST_RECORD_DELIMITER)])
  const record = Buffer.concat([unpadded, Buffer.alloc(Math.max(0, (options.paddedBytes ?? 0) - unpadded.length))])
  if (record.length + TAG_BYTES > RECORD_SIZE) throw new Error("プッシュの本文が長すぎます")
  const cipher = createCipheriv("aes-128-gcm", contentKey, nonce, { authTagLength: TAG_BYTES })
  const sealed = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()])

  // RFC 8188 の 2.1: salt ‖ レコードの長さ ‖ 鍵の ID の長さ ‖ 鍵の ID（送り主の公開鍵）
  const sizes = Buffer.alloc(5)
  sizes.writeUInt32BE(RECORD_SIZE, 0)
  sizes.writeUInt8(senderPublicKey.length, 4)
  return Buffer.concat([salt, sizes, senderPublicKey, sealed])
}

/** 送る中身。名前や ID は入れず、文は端末が区分から決める */
export function encryptPushCategory(category: PushCategory, keys: PushKeys): Buffer {
  return encryptPushBody(Buffer.from(JSON.stringify({ v: 1, c: category })), keys, { paddedBytes: PADDED_BYTES })
}

const encodeJson = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")

/** 送り先のオリジンに向けた Authorization ヘッダ（RFC 8292 の 2 と 3） */
export function vapidAuthorization(origin: string, { publicKey, signingKey }: VapidKeys, now: Date): string {
  const claims = { aud: origin, exp: Math.floor(now.getTime() / 1000) + VAPID_LIFETIME_SEC, sub: VAPID_SUBJECT }
  const unsigned = `${encodeJson({ typ: "JWT", alg: "ES256" })}.${encodeJson(claims)}`
  const signature = sign("sha256", Buffer.from(unsigned), { key: signingKey, dsaEncoding: "ieee-p1363" })
  return `vapid t=${unsigned}.${signature.toString("base64url")}, k=${publicKey}`
}

/** 秘密鍵から公開鍵を作って、組が合うかを確かめる。合わなければ null */
function parseVapidKeys(publicKey: string, privateKey: string): VapidKeys | null {
  const publicBytes = decodePublicKey(publicKey)
  const privateBytes = decodeBytes(privateKey, PRIVATE_KEY_BYTES)
  if (!publicBytes || !privateBytes) return null
  try {
    const pair = createECDH(CURVE)
    pair.setPrivateKey(privateBytes)
    if (!pair.getPublicKey().equals(publicBytes)) return null
    const coordinate = (start: number) => publicBytes.subarray(start, start + 32).toString("base64url")
    const jwk = { kty: "EC", crv: "P-256", x: coordinate(1), y: coordinate(33), d: privateKey }
    return { publicKey, signingKey: createPrivateKey({ key: jwk, format: "jwk" }) }
  } catch {
    // 0 など、秘密鍵として使えない値
    return null
  }
}

let cache: { signature: string; keys: VapidKeys | null } | null = null

/**
 * この環境の VAPID の鍵。なければ null（プッシュだけを使わない）。
 * 片方だけ・形が違う・組が合わないときも null にして、ログに 1 回だけ出す。起動とお知らせは止めない（#376 の design D9）
 */
export function currentVapidKeys(env: Env = process.env): VapidKeys | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() ?? ""
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() ?? ""
  const signature = `${publicKey}\u0000${privateKey}`
  if (cache?.signature === signature) return cache.keys
  const isUnset = !publicKey && !privateKey
  const keys = isUnset ? null : parseVapidKeys(publicKey, privateKey)
  if (!isUnset && !keys) {
    console.error("[push] 鍵が正しくないので、プッシュ通知を使いません: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY")
  }
  cache = { signature, keys }
  return keys
}
