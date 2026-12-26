import { E1_PREFIX, parseE1Envelope, type E1Envelope } from "@/shared/schemas/e2ee"
import type { E2eeCell } from "../encryptedColumns"
import { valueAad } from "./aad"
import { open, seal } from "./aesGcm"
import { E2eeCryptoError, fromBase64Url, toBase64Url, utf8 } from "./bytes"
import type { DataKey, GroupDataKey, OpenedValue, PlainText, SealedText, SealedValue } from "./kinds"

/** 個人の値を暗号化する鍵（DK）と、その版 */
export interface ValueKey {
  version: number
  key: DataKey
}

/** グループの値を暗号化する鍵（GK から導いた値の鍵。importGroupValueKey）と、その ID */
export interface GroupValueKey {
  keyId: string
  key: GroupDataKey
}

/** 値を、個人の鍵なら `e1.p<版>.<本体>`、グループの鍵なら `e1.g<鍵の ID>.<本体>` にする。同じ値でも毎回違う暗号文になる */
export async function encryptValue(
  valueKey: ValueKey | GroupValueKey,
  cell: E2eeCell,
  plain: PlainText
): Promise<SealedValue> {
  const mark = "keyId" in valueKey ? `g${valueKey.keyId}` : `p${valueKey.version}`
  const value = `${E1_PREFIX}${mark}.${toBase64Url(await seal(valueKey.key, utf8(plain), valueAad(cell)))}`
  if (!parseE1Envelope(value)) throw new E2eeCryptoError("format")
  return value as SealedValue
}

/** 値を暗号化したのがその鍵か（個人の鍵なら版、グループの鍵なら ID が同じか） */
function isSealedWith(envelope: E1Envelope, valueKey: ValueKey | GroupValueKey): boolean {
  if ("keyId" in valueKey) return envelope.scope === "group" && envelope.keyId === valueKey.keyId
  return envelope.scope === "personal" && envelope.version === valueKey.version
}

/**
 * `e1.` の値を解く。形・鍵（個人の版かグループの鍵の ID）・置き場所（テーブル・列・行）のどれかが違えば E2eeCryptoError。
 * 行のスコープに合う鍵を渡すのは呼ぶ側の役目（個人の行にグループの鍵を渡さない）
 */
export async function decryptValue(
  valueKey: ValueKey | GroupValueKey,
  cell: E2eeCell,
  value: SealedText
): Promise<OpenedValue> {
  const envelope = parseE1Envelope(value)
  if (!envelope) throw new E2eeCryptoError("format")
  if (!isSealedWith(envelope, valueKey)) throw new E2eeCryptoError("version")
  const plain = await open(valueKey.key, fromBase64Url(value.slice(value.lastIndexOf(".") + 1)), valueAad(cell))
  // ignoreBOM: 先頭の U+FEFF も値の一部として残す
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(plain) as OpenedValue
}
