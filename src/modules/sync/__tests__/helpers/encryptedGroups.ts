import type { GroupEncryption } from "@/modules/e2ee/domain/groupEncryption"

const KEY_ID = "AAAAAAAAAAAAAAA1"

/** 今の鍵の、形の正しい値（中身は解けない） */
export const GROUP_VALUE = `e1.g${KEY_ID}.${Buffer.alloc(40, 7).toString("base64url")}`

/** ロックした ID だけを数え、どの ID のグループも暗号化してあるものとして返す */
class EncryptedGroups extends Map<string, GroupEncryption> {
  get(id: string): GroupEncryption {
    const at = new Date("2026-01-01T00:00:00Z")
    return { id, currentKeyId: KEY_ID, encryptionStartedAt: at, migratedAt: at, rotationNeededAt: null }
  }
}

/**
 * groupEncryptionState のモック: どのグループも暗号化してある。版は 4 で送る。
 * グループの状態ごとの受け付け（#300）は実 DB のテストと e2eeRules.test.ts で確かめる
 */
export const encryptedGroups = {
  findListGroupIds: async () => [],
  lockGroupsForWrite: async (_tx?: unknown, ids: readonly string[] = []) => {
    const groups = new EncryptedGroups()
    for (const id of ids) groups.set(id, groups.get(id))
    return groups
  },
}
