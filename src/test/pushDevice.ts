import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto"

/** Web Push（#376）のテストで使う、サーバーの鍵と受け取る端末。鍵は毎回作る */

const CURVE = "prime256v1"

export function createVapidEnv(): { VAPID_PUBLIC_KEY: string; VAPID_PRIVATE_KEY: string } {
  const pair = createECDH(CURVE)
  pair.generateKeys()
  return {
    VAPID_PUBLIC_KEY: pair.getPublicKey("base64url"),
    // 先頭の 0 が落ちて 32 バイトより短くなることがあるので、そろえる
    VAPID_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32), pair.getPrivateKey()]).subarray(-32).toString("base64url"),
  }
}

export function createPushDevice(host = "fcm.googleapis.com") {
  const pair = createECDH(CURVE)
  pair.generateKeys()
  const auth = randomBytes(16)
  return {
    endpoint: `https://${host}/fcm/send/${randomBytes(12).toString("base64url")}`,
    p256dh: pair.getPublicKey("base64url"),
    auth: auth.toString("base64url"),
    /** 受け取る側の手順（RFC 8291・8188）で解き、詰め物を含む中身を返す */
    decrypt(body: Uint8Array): Buffer {
      const bytes = Buffer.from(body)
      const salt = bytes.subarray(0, 16)
      const keyLength = bytes.readUInt8(20)
      const senderKey = bytes.subarray(21, 21 + keyLength)
      const sealed = bytes.subarray(21 + keyLength)
      const derive = (key: Buffer, saltBytes: Buffer, info: Buffer, length: number) =>
        Buffer.from(hkdfSync("sha256", key, saltBytes, info, length))
      const info = Buffer.concat([Buffer.from("WebPush: info\0"), pair.getPublicKey(), senderKey])
      const inputKey = derive(pair.computeSecret(senderKey), auth, info, 32)
      const key = derive(inputKey, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16)
      const nonce = derive(inputKey, salt, Buffer.from("Content-Encoding: nonce\0"), 12)
      const decipher = createDecipheriv("aes-128-gcm", key, nonce)
      decipher.setAuthTag(sealed.subarray(-16))
      return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
    },
    /** 詰め物と区切りを外した本文 */
    read(body: Uint8Array): string {
      const record = this.decrypt(body)
      return record.subarray(0, record.lastIndexOf(2)).toString()
    },
  }
}

export type PushDevice = ReturnType<typeof createPushDevice>
