import { qrWrapAad, type GroupKeyRef } from "./aad"
import { KEY_BYTES, assertKeyBytes, fromBase64Url, randomBytes, toBase64Url, utf8, type Bytes } from "./bytes"
import { groupKeyOf, type GroupKey } from "./groupKey"
import { hkdf, importRawAesKey } from "./keys"
import type { SecretBytes } from "./kinds"
import { unwrapBytes, wrapBytes } from "./wrap"

/**
 * QR コードの招待の秘密 S（#300。design-invite.md の「QR コード」）。S から照合の値と包む鍵を導く。
 * S はサーバーに送らず、保存もしない。読み取る端末は、照合するまでグループの ID を知らないので、salt は使わない
 */

const INFO = {
  lookup: "shopping-memos/e2ee/qr/lookup/v1",
  wrap: "shopping-memos/e2ee/qr/wrap/v1",
} as const
const NO_SALT: Bytes = new Uint8Array(0)

/** URL にしない。ふつうのカメラで読んでも、どこにも送られないようにする */
const QR_PREFIX = "shopping-memos-join:1:"

const derive = (secret: Bytes, info: string) => {
  assertKeyBytes(secret)
  return hkdf(secret, NO_SALT, utf8(info))
}

export function generateQrSecret(): Bytes {
  return randomBytes(KEY_BYTES)
}

/** QR コードに入れる文字列 */
export function formatQrInvite(secret: SecretBytes): string {
  assertKeyBytes(secret)
  return QR_PREFIX + toBase64Url(secret)
}

/** 読み取った文字列から S を取り出す。このアプリの招待でなければ null */
export function parseQrInvite(text: string): Bytes | null {
  if (!text.startsWith(QR_PREFIX)) return null
  try {
    const secret = fromBase64Url(text.slice(QR_PREFIX.length))
    assertKeyBytes(secret)
    return secret
  } catch {
    return null
  }
}

/** 照合の値（base64url）。サーバーは hashSecretValue だけを置く */
export async function deriveQrLookupValue(secret: SecretBytes): Promise<string> {
  return toBase64Url(await derive(secret, INFO.lookup))
}

/** グループの鍵を、S から導いた鍵で包む */
export async function wrapForQr(secret: SecretBytes, groupKey: GroupKey): Promise<string> {
  assertKeyBytes(groupKey.raw)
  return wrapBytes(await importRawAesKey(await derive(secret, INFO.wrap)), qrWrapAad(groupKey), groupKey.raw)
}

/** wrapForQr の逆。S を知らないサーバーは、これで解ける包みを作れない */
export async function openQrWrap(
  secret: SecretBytes,
  { groupId, keyId, version }: GroupKeyRef,
  wrapped: string
): Promise<GroupKey> {
  const wrappingKey = await importRawAesKey(await derive(secret, INFO.wrap))
  const raw = await unwrapBytes(wrappingKey, qrWrapAad({ groupId, keyId, version }), wrapped)
  assertKeyBytes(raw)
  return groupKeyOf({ groupId, keyId, version }, raw)
}
