import { E1_PREFIX } from "@/shared/schemas/e2ee"
import { decryptValue, type ValueKey } from "../../domain/crypto"
import type { E2eeCell } from "../../domain/encryptedColumns"

/** 解けない `e1.` の値の代わりに画面に出す文字（#299）。暗号文の文字列は画面に出さない */
export const UNREADABLE_TEXT = "（読めない値）"

/** `e1.` の値を画面に出す文字にする。鍵がない・解けないときは UNREADABLE_TEXT。平文はそのまま返す */
export async function readableText(value: string, cell: E2eeCell, key: ValueKey | null): Promise<string> {
  if (!value.startsWith(E1_PREFIX)) return value
  if (!key) return UNREADABLE_TEXT
  try {
    return await decryptValue(key, cell, value)
  } catch {
    return UNREADABLE_TEXT
  }
}
