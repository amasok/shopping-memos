import { decryptValue, importGroupValueKey, type GroupKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"

/** 行の name の `e1.` の値を、その鍵で解く（個人の鍵か、グループの鍵） */
export async function openRow(key: ValueKey | GroupKey, table: E2eeTable, rowId: string, value: string): Promise<string> {
  const from = "raw" in key ? await importGroupValueKey(key) : key
  return decryptValue(from, { table, column: "name", rowId }, value)
}
