import { wrapAad, type WrapContext } from "./aad"
import { open, seal } from "./aesGcm"
import { E2eeCryptoError, assertKeyBytes, fromBase64Url, toBase64Url, type Bytes } from "./bytes"
import type { RawKey, WrappedKind, WrappingKey } from "./kinds"

const W1_PREFIX = "w1."

/** バイト列を `w1.<本体>` に包む。長さは確かめない */
export async function wrapBytes(wrappingKey: CryptoKey, aad: Bytes, plain: Bytes): Promise<string> {
  return W1_PREFIX + toBase64Url(await seal(wrappingKey, plain, aad))
}

/** wrapBytes の逆 */
export async function unwrapBytes(wrappingKey: CryptoKey, aad: Bytes, wrapped: string): Promise<Bytes> {
  if (!wrapped.startsWith(W1_PREFIX)) throw new E2eeCryptoError("format")
  return open(wrappingKey, fromBase64Url(wrapped.slice(W1_PREFIX.length)), aad)
}

/** 32 バイトの鍵（AK・DK）を `w1.<本体>` に包む */
export async function wrapKeyBytes<Kind extends WrappedKind>(
  wrappingKey: WrappingKey<Kind>,
  context: WrapContext,
  key: NoInfer<RawKey<Kind>>
): Promise<string> {
  assertKeyBytes(key)
  return wrapBytes(wrappingKey, wrapAad(context), key)
}

/** 包みを解く。包む鍵か、持ち主・種類・参照・中身・版のどれかが違えば E2eeCryptoError */
export async function unwrapKeyBytes<Kind extends WrappedKind>(
  wrappingKey: WrappingKey<Kind>,
  context: WrapContext,
  wrapped: string
): Promise<RawKey<Kind>> {
  const key = await unwrapBytes(wrappingKey, wrapAad(context), wrapped)
  assertKeyBytes(key)
  return key as RawKey<Kind>
}
