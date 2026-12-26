import { E1_PREFIX } from "@/shared/schemas/e2ee"
import { decryptValue, type GroupValueKey, type SealedText, type ValueKey } from "../../domain/crypto"
import { UNREADABLE_TEXT, type E2eeCell } from "../../domain/encryptedColumns"

/** `e1.` の値を画面に出す文字にする。鍵がない・解けないときは UNREADABLE_TEXT。平文はそのまま返す */
export async function readableText(
  value: SealedText,
  cell: E2eeCell,
  key: ValueKey | GroupValueKey | null
): Promise<string> {
  if (!value.startsWith(E1_PREFIX)) return value
  if (!key) return UNREADABLE_TEXT
  try {
    return await decryptValue(key, cell, value)
  } catch {
    return UNREADABLE_TEXT
  }
}
