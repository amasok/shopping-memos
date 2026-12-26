import { deviceCopyAad } from "./aad"
import { open, seal } from "./aesGcm"
import { utf8, type Bytes } from "./bytes"
import type { DeviceCopyKey } from "./kinds"

/**
 * 作り直しの写し（#299。design-recovery.md）の暗号化。鍵はその端末だけのもので、取り出せず、サーバーにも送らない。
 * アカウントの鍵とは関係がないので、パスキーと復旧キーを全部なくしても、この端末でなら解ける
 */
export async function generateDeviceCopyKey(): Promise<DeviceCopyKey> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
  return key as DeviceCopyKey
}

export function sealDeviceCopy(key: DeviceCopyKey, userId: string, json: string): Promise<Bytes> {
  return seal(key, utf8(json), deviceCopyAad(userId))
}

/** sealDeviceCopy の逆。鍵か利用者が違うか、書き換えられていれば E2eeCryptoError */
export async function openDeviceCopy(key: DeviceCopyKey, userId: string, sealed: Bytes): Promise<string> {
  const plain = await open(key, sealed, deviceCopyAad(userId))
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(plain)
}
