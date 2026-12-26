import { memberProofMessage, previousKeyAad, selfWrapAad, type GroupKeyRef } from "./aad"
import { E2eeCryptoError, KEY_BYTES, assertKeyBytes, fromBase64Url, randomBytes, toBase64Url, utf8, type Bytes } from "./bytes"
import { hkdf, importRawAesKey } from "./keys"
import type { DataKey, GroupDataKey, GroupKeyBytes, SecretBytes } from "./kinds"
import type { GroupValueKey } from "./value"
import { unwrapBytes, wrapBytes } from "./wrap"

/**
 * グループの鍵（GK）と、そこから導く鍵（#300。design.md の D1）
 *
 * GK(版 n) ─HKDF→ 値の鍵・前の鍵を包む鍵・証しの鍵・通行の値
 *
 * GK そのものは暗号の処理に使わず、HKDF の入力と、包む中身にだけ使う
 */

const INFO = {
  value: "shopping-memos/e2ee/group/value/v1",
  previous: "shopping-memos/e2ee/group/previous/v1",
  proof: "shopping-memos/e2ee/group/proof/v1",
  access: "shopping-memos/e2ee/group/access/v1",
} as const

const KEY_ID_BYTES = 12

/** 生のグループの鍵。使い終わったら raw を 0 で埋める */
export interface GroupKey extends GroupKeyRef {
  raw: GroupKeyBytes
}

/** 包みや写しを解いた 32 バイトを、グループの鍵にする。長さは、解いた側か、鍵を使う関数が確かめる */
export function groupKeyOf({ groupId, keyId, version }: GroupKeyRef, raw: SecretBytes): GroupKey {
  return { groupId, keyId, version, raw: raw as Bytes as GroupKeyBytes }
}

/** 前の鍵の包み。keyId は、包まれている前の鍵の ID */
export interface PreviousKeyLink {
  keyId: string
  wrapped: string
}

const derive = ({ raw, groupId }: GroupKey, info: string) => {
  assertKeyBytes(raw)
  return hkdf(raw, utf8(groupId), utf8(info))
}

/** 導いた値を、取り出せない AES の鍵にする。途中のバイト列は残さない（#428 で、サーバーも要求の間だけ開くため） */
async function deriveAesKey(groupKey: GroupKey, info: string): Promise<CryptoKey> {
  const raw = await derive(groupKey, info)
  try {
    return await importRawAesKey(raw)
  } finally {
    raw.fill(0)
  }
}

/** 新しいグループの鍵を、乱数の ID で作る。最初の鍵は版 1、入れ替えは今の版 + 1 */
export function generateGroupKey(groupId: string, version: number): GroupKey {
  return groupKeyOf({ groupId, keyId: toBase64Url(randomBytes(KEY_ID_BYTES)), version }, randomBytes(KEY_BYTES))
}

/** 行の値とグループの名前を暗号化する、取り出せない鍵 */
export async function importGroupValueKey(groupKey: GroupKey): Promise<GroupValueKey> {
  return { keyId: groupKey.keyId, key: (await deriveAesKey(groupKey, INFO.value)) as GroupDataKey }
}

/** 通行の値。今の鍵を持つことをサーバーに示す（サーバーは hashSecretValue だけを置く）。ログ・エラーに出さない */
export async function deriveGroupAccessValue(groupKey: GroupKey): Promise<string> {
  return toBase64Url(await derive(groupKey, INFO.access))
}

// ---- self（本人の DK で包んだもの） ----

/** 受け取ったグループの鍵を、本人の DK で包み直す */
export async function wrapForSelf(dataKey: DataKey, userId: string, groupKey: GroupKey): Promise<string> {
  assertKeyBytes(groupKey.raw)
  return wrapBytes(dataKey, selfWrapAad(groupKey, userId), groupKey.raw)
}

/** wrapForSelf の逆。鍵・利用者・グループ・鍵の ID・版のどれかが違えば E2eeCryptoError */
export async function openSelfWrap(
  dataKey: DataKey,
  userId: string,
  ref: GroupKeyRef,
  wrapped: string
): Promise<GroupKey> {
  const raw = await unwrapBytes(dataKey, selfWrapAad(ref, userId), wrapped)
  assertKeyBytes(raw)
  return groupKeyOf(ref, raw)
}

// ---- 前の鍵の鎖 ----

/** 1 つ前の版の鍵を、新しい鍵で包む */
export async function wrapPreviousKey(current: GroupKey, previous: GroupKey): Promise<string> {
  if (previous.groupId !== current.groupId || previous.version !== current.version - 1) throw new E2eeCryptoError("version")
  assertKeyBytes(previous.raw)
  const wrappingKey = await deriveAesKey(current, INFO.previous)
  return wrapBytes(wrappingKey, previousKeyAad(current, previous.keyId), previous.raw)
}

/** 1 つ前の版の鍵を開く。新しい鍵を持たない人（サーバー・抜けた人）は、開くことも作ることもできない */
export async function openPreviousKey(current: GroupKey, { keyId, wrapped }: PreviousKeyLink): Promise<GroupKey> {
  if (current.version <= 1) throw new E2eeCryptoError("version")
  const wrappingKey = await deriveAesKey(current, INFO.previous)
  const raw = await unwrapBytes(wrappingKey, previousKeyAad(current, keyId), wrapped)
  assertKeyBytes(raw)
  return groupKeyOf({ groupId: current.groupId, keyId, version: current.version - 1 }, raw)
}

const isSameBytes = (a: Bytes, b: Bytes) => a.length === b.length && a.every((byte, i) => byte === b[i])

/**
 * 公開鍵で包まれて届いた鍵が、鎖をたどって、すでに持っている鍵と同じ値に行き着くか（design.md の「偽の鍵を受け取らない」の 2）。
 * サーバーは前の鍵を知らないので、偽の鍵からつながる鎖を作れない。持っている鍵より古い版は false
 * @param links 届いた鍵の 1 つ前の版から、版の大きい順
 */
export async function connectsToHeldKey(
  candidate: GroupKey,
  links: readonly PreviousKeyLink[],
  held: GroupKey
): Promise<boolean> {
  if (candidate.groupId !== held.groupId || candidate.version < held.version) return false
  let key = candidate
  // 途中で開いた前の鍵。呼ぶ側には渡らないので、ここで 0 で埋める
  const opened: GroupKey[] = []
  try {
    for (const link of links) {
      if (key.version === held.version) break
      key = await openPreviousKey(key, link)
      opened.push(key)
    }
    return key.version === held.version && key.keyId === held.keyId && isSameBytes(key.raw, held.raw)
  } catch (error) {
    if (error instanceof E2eeCryptoError) return false
    throw error
  } finally {
    for (const { raw } of opened) raw.fill(0)
  }
}

// ---- メンバーの公開鍵の証し ----

async function importProofKey(groupKey: GroupKey): Promise<CryptoKey> {
  const raw = await derive(groupKey, INFO.proof)
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
}

/** メンバーの公開鍵の証し（base64url）。グループの鍵を持つ人だけが作れる */
export async function memberProof(groupKey: GroupKey, userId: string, publicKey: string): Promise<string> {
  const message = memberProofMessage(groupKey.groupId, userId, publicKey)
  return toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", await importProofKey(groupKey), message)))
}

/** 証しが合うか。合わない相手（公開鍵がすり替えられたかもしれない人）には、鍵を包まない */
export async function verifyMemberProof(
  groupKey: GroupKey,
  userId: string,
  publicKey: string,
  proof: string
): Promise<boolean> {
  const key = await importProofKey(groupKey)
  try {
    const message = memberProofMessage(groupKey.groupId, userId, publicKey)
    return await crypto.subtle.verify("HMAC", key, fromBase64Url(proof), message)
  } catch (error) {
    // サーバーから来た値の形が違う
    if (error instanceof E2eeCryptoError) return false
    throw error
  }
}
