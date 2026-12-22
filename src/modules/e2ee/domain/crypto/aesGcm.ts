import { E2eeCryptoError, randomBytes, type Bytes } from "./bytes"

const IV_BYTES = 12
const TAG_BYTES = 16

/** AES-256-GCM で暗号化し、IV ‖ 暗号文 ‖ タグ を返す。IV は毎回乱数 */
export async function seal(key: CryptoKey, plain: Bytes, aad: Bytes): Promise<Bytes> {
  const iv = randomBytes(IV_BYTES)
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, plain))
  const sealed = new Uint8Array(IV_BYTES + encrypted.length)
  sealed.set(iv)
  sealed.set(encrypted, IV_BYTES)
  return sealed
}

/** seal の値を解く。鍵・AAD が違うか、書き換えられていれば E2eeCryptoError */
export async function open(key: CryptoKey, sealed: Bytes, aad: Bytes): Promise<Bytes> {
  if (sealed.length < IV_BYTES + TAG_BYTES) throw new E2eeCryptoError("format")
  const iv = sealed.slice(0, IV_BYTES)
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, sealed.slice(IV_BYTES))
    )
  } catch {
    throw new E2eeCryptoError("decrypt")
  }
}
