import {
  E2eeCryptoError,
  decryptValue,
  type GroupValueKey,
  type OpenedValue,
  type SealedText,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import type { McpToolContext, McpToolRefusal } from "./tool"

const NOT_MIGRATED: McpToolRefusal = {
  ok: false,
  code: "migration_incomplete",
  message: "買い物メモのアプリを開いて、暗号化を済ませてください。済むまで、この道具は使えません。",
}
const KEY_CHANGED: McpToolRefusal = {
  ok: false,
  code: "key_changed",
  message: "暗号化の鍵が変わりました。買い物メモの設定で、トークンを発行し直してください。",
}

/** 個人の行を扱ってよい状態か。平文が混じっている間と、トークンを確かめた後に鍵が作り直されたときは断る */
export function refuseKeyState(
  { migrated, generation }: { migrated: boolean; generation: number | null },
  { keyGeneration }: Pick<McpToolContext, "keyGeneration">
): McpToolRefusal | null {
  if (!migrated) return NOT_MIGRATED
  return generation === keyGeneration ? null : KEY_CHANGED
}

/** 選んだ範囲（個人か 1 つのグループ）の値を解く。解けない値は null */
export type OpenValue = (cell: E2eeCell, value: SealedText) => Promise<OpenedValue | null>

/** 解けない値（別の鍵・壊れた値・平文）は null */
export async function decryptOrNull(
  key: ValueKey | GroupValueKey,
  cell: E2eeCell,
  value: SealedText
): Promise<OpenedValue | null> {
  try {
    return await decryptValue(key, cell, value)
  } catch (error) {
    if (error instanceof E2eeCryptoError) return null
    throw error
  }
}
