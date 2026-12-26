import { sealedKeyAad, type GroupKeyRef } from "./aad"
import { open, seal } from "./aesGcm"
import { E2eeCryptoError, assertKeyBytes, fromBase64Url, toBase64Url, utf8, type Bytes } from "./bytes"
import { groupKeyOf, type GroupKey } from "./groupKey"
import { PUBLIC_KEY_BYTES, importPublicKey, type IdentityKey } from "./identityKey"
import { hkdf, importRawAesKey } from "./keys"

/**
 * 相手の公開鍵で包んだグループの鍵（sealed。#300。design.md の D1）:
 * `g1.<base64url(一時の公開鍵 65 バイト ‖ IV ‖ 暗号文 ‖ タグ)>`
 *
 * 公開鍵を知る人ならだれでも作れるので、解けただけでは信用しない（connectsToHeldKey など、偽の鍵の確かめを通す）
 */

const G1_PREFIX = "g1."
const SEALED_INFO = "shopping-memos/e2ee/group/sealed/v1"

function concat(a: Bytes, b: Bytes): Bytes {
  const joined = new Uint8Array(a.length + b.length)
  joined.set(a)
  joined.set(b, a.length)
  return joined
}

/** ECDH の共有の値から、包む鍵を導く。salt は 2 つの公開鍵（一時 ‖ 相手） */
async function deriveSealingKey(privateKey: CryptoKey, publicKey: CryptoKey, ephemeral: Bytes, recipient: Bytes) {
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256))
  try {
    return await importRawAesKey(await hkdf(shared, concat(ephemeral, recipient), utf8(SEALED_INFO)))
  } finally {
    shared.fill(0)
  }
}

/** グループの鍵を、相手の公開鍵で包む。相手の公開鍵は、証しか確認番号で確かめてから渡す */
export async function sealGroupKey(
  groupKey: GroupKey,
  recipient: { userId: string; publicKey: string }
): Promise<string> {
  assertKeyBytes(groupKey.raw)
  const recipientKey = await importPublicKey(recipient.publicKey)
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])
  const ephemeral = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const key = await deriveSealingKey(pair.privateKey, recipientKey, ephemeral, fromBase64Url(recipient.publicKey))
  return G1_PREFIX + toBase64Url(concat(ephemeral, await seal(key, groupKey.raw, sealedKeyAad(groupKey, recipient.userId))))
}

/** 自分あての sealed を開く。形・相手・グループ・鍵の ID・版のどれかが違えば E2eeCryptoError */
export async function openSealedGroupKey(
  identity: Pick<IdentityKey, "publicKey" | "privateKey">,
  userId: string,
  { groupId, keyId, version }: GroupKeyRef,
  sealed: string
): Promise<GroupKey> {
  if (!sealed.startsWith(G1_PREFIX)) throw new E2eeCryptoError("format")
  const body = fromBase64Url(sealed.slice(G1_PREFIX.length))
  const ephemeral = body.slice(0, PUBLIC_KEY_BYTES)
  const ephemeralKey = await importPublicKey(toBase64Url(ephemeral))
  const key = await deriveSealingKey(identity.privateKey, ephemeralKey, ephemeral, fromBase64Url(identity.publicKey))
  const raw = await open(key, body.slice(PUBLIC_KEY_BYTES), sealedKeyAad({ groupId, keyId, version }, userId))
  assertKeyBytes(raw)
  return groupKeyOf({ groupId, keyId, version }, raw)
}
