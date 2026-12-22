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
  /** 包む鍵の種類（passkey・recovery・account） */
  kind: string
  /** credentialId・`recovery`・`account` */
  ref: string
  /** 中身（account = AK、data = DK） */
  target: string
  /** 中身の鍵の版（世代） */
  version: number
}

/** 包みの AAD: `shopping-memos:w1:<利用者 ID>:<種類>:<参照>:<中身>:<版>` */
export function wrapAad({ userId, kind, ref, target, version }: WrapContext): Bytes {
  if (!Number.isSafeInteger(version) || version < 1) throw new E2eeCryptoError("format")
  return join("shopping-memos:w1", [userId, kind, ref, target, String(version)])
}
