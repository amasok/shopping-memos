import { E1_PREFIX, parseE1Envelope } from "@/shared/schemas/e2ee"
import type { E2eeCell } from "../encryptedColumns"
import { valueAad } from "./aad"
import { open, seal } from "./aesGcm"
import { E2eeCryptoError, fromBase64Url, toBase64Url, utf8 } from "./bytes"

/** 値を暗号化する鍵（DK）と、その版 */
export interface ValueKey {
  version: number
  key: CryptoKey
}

/** 値を `e1.p<版>.<本体>` にする。同じ値でも毎回違う暗号文になる */
export async function encryptValue({ version, key }: ValueKey, cell: E2eeCell, plain: string): Promise<string> {
  const value = `${E1_PREFIX}p${version}.${toBase64Url(await seal(key, utf8(plain), valueAad(cell)))}`
  if (!parseE1Envelope(value)) throw new E2eeCryptoError("format")
  return value
}

/** `e1.` の値を解く。形・鍵の版・置き場所（テーブル・列・行）のどれかが違えば E2eeCryptoError */
export async function decryptValue({ version, key }: ValueKey, cell: E2eeCell, value: string): Promise<string> {
  const envelope = parseE1Envelope(value)
  if (!envelope) throw new E2eeCryptoError("format")
  if (envelope.version !== version) throw new E2eeCryptoError("version")
  const plain = await open(key, fromBase64Url(value.slice(value.lastIndexOf(".") + 1)), valueAad(cell))
  // ignoreBOM: 先頭の U+FEFF も値の一部として残す
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(plain)
}
