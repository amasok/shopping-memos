import type { E2eeCell } from "../encryptedColumns"
import { E2eeCryptoError, utf8, type Bytes } from "./bytes"

/**
 * AAD（暗号文と一緒に確かめる、置き場所の印）の作り方。#304 のサーバーも同じ関数を使う。
 * 区切りの `:` が入った部品を許すと、違う組が同じ AAD になりうるので断る
 */
function join(prefix: string, parts: readonly string[]): Bytes {
  if (parts.some((part) => part === "" || part.includes(":"))) throw new E2eeCryptoError("format")
  return utf8([prefix, ...parts].join(":"))
}

/** 鍵の版（1 以上の整数）の文字 */
function versionPart(version: number): string {
  if (!Number.isSafeInteger(version) || version < 1) throw new E2eeCryptoError("format")
  return String(version)
}

/** 値の AAD: `shopping-memos:e1:<テーブル>.<列>:<行の ID>` */
export function valueAad({ table, column, rowId }: E2eeCell): Bytes {
  return join("shopping-memos:e1", [`${table}.${column}`, rowId])
}

/** 作り直しの写しの AAD: `shopping-memos:copy:<利用者 ID>` */
export function deviceCopyAad(userId: string): Bytes {
  return join("shopping-memos:copy", [userId])
}

/** 包みの持ち主・包む鍵・中身 */
export interface WrapContext {
  userId: string
  /** 包む鍵の種類（passkey・recovery・account・mcp） */
  kind: string
  /** credentialId・`recovery`・`account`・外部のエージェントのトークンの ID */
  ref: string
  /** 中身（account = AK、data = DK） */
  target: string
  /** 中身の鍵の版（世代） */
  version: number
}

/** 包みの AAD: `shopping-memos:w1:<利用者 ID>:<種類>:<参照>:<中身>:<版>` */
export function wrapAad({ userId, kind, ref, target, version }: WrapContext): Bytes {
  return join("shopping-memos:w1", [userId, kind, ref, target, versionPart(version)])
}

// ---- グループの鍵（#300。design.md の D1） ----

/** どのグループの、どの鍵か */
export interface GroupKeyRef {
  groupId: string
  /** 鍵の ID（generateGroupKeyId） */
  keyId: string
  /** 鍵の版。入れ替えるたびに 1 つ大きくなる */
  version: number
}

const refParts = ({ groupId, keyId, version }: GroupKeyRef) => [groupId, keyId, versionPart(version)]

/** 公開鍵の組の秘密鍵の包みの AAD: `shopping-memos:w1-identity:<利用者 ID>:<個人の鍵の世代>:<公開鍵>` */
export function identityWrapAad(userId: string, generation: number, publicKey: string): Bytes {
  return join("shopping-memos:w1-identity", [userId, versionPart(generation), publicKey])
}

/** 本人の DK で包んだグループの鍵（self）の AAD: `shopping-memos:w1-group-self:<グループ ID>:<鍵の ID>:<版>:<利用者 ID>` */
export function selfWrapAad(ref: GroupKeyRef, userId: string): Bytes {
  return join("shopping-memos:w1-group-self", [...refParts(ref), userId])
}

/**
 * 前の鍵の包み（鎖）の AAD: `shopping-memos:w1-group-previous:<グループ ID>:<包む鍵の ID>:<包む鍵の版>:<前の鍵の ID>`。
 * 前の鍵の版は、いつも包む鍵の版の 1 つ前
 */
export function previousKeyAad(ref: GroupKeyRef, previousKeyId: string): Bytes {
  return join("shopping-memos:w1-group-previous", [...refParts(ref), previousKeyId])
}

/** QR コードの秘密で包んだグループの鍵の AAD: `shopping-memos:w1-group-qr:<グループ ID>:<鍵の ID>:<版>` */
export function qrWrapAad(ref: GroupKeyRef): Bytes {
  return join("shopping-memos:w1-group-qr", refParts(ref))
}

/** 相手の公開鍵で包んだグループの鍵（sealed）の AAD: `shopping-memos:g1:<グループ ID>:<鍵の ID>:<版>:<相手の利用者 ID>` */
export function sealedKeyAad(ref: GroupKeyRef, userId: string): Bytes {
  return join("shopping-memos:g1", [...refParts(ref), userId])
}

/** メンバーの公開鍵の証しの HMAC の入力: `shopping-memos:member-proof:<グループ ID>:<利用者 ID>:<公開鍵>` */
export function memberProofMessage(groupId: string, userId: string, publicKey: string): Bytes {
  return join("shopping-memos:member-proof", [groupId, userId, publicKey])
}

/** 確認番号のハッシュの入力: `shopping-memos:confirmation:<利用者 ID>:<公開鍵>` */
export function confirmationMessage(userId: string, publicKey: string): Bytes {
  return join("shopping-memos:confirmation", [userId, publicKey])
}
