import { wrapAad, type WrapContext } from "./aad"
import { open, seal } from "./aesGcm"
import { E2eeCryptoError, assertKeyBytes, fromBase64Url, toBase64Url, type Bytes } from "./bytes"

const W1_PREFIX = "w1."

/** 32 バイトの鍵（AK・DK）を `w1.<本体>` に包む */
export async function wrapKeyBytes(wrappingKey: CryptoKey, context: WrapContext, key: Bytes): Promise<string> {
  assertKeyBytes(key)
  return W1_PREFIX + toBase64Url(await seal(wrappingKey, key, wrapAad(context)))
}

/** 包みを解く。包む鍵か、持ち主・種類・参照・中身・版のどれかが違えば E2eeCryptoError */
export async function unwrapKeyBytes(wrappingKey: CryptoKey, context: WrapContext, wrapped: string): Promise<Bytes> {
  if (!wrapped.startsWith(W1_PREFIX)) throw new E2eeCryptoError("format")
  const key = await open(wrappingKey, fromBase64Url(wrapped.slice(W1_PREFIX.length)), wrapAad(context))
  assertKeyBytes(key)
  return key
}
