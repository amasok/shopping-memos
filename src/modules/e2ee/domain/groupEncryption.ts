import type { GroupEncryptionState } from "@/shared/schemas/sync"

/** グループの暗号化の状態の列（#300。design-migration.md の「グループの状態」） */
export interface GroupEncryption {
  id: string
  /** 今の鍵の ID。平文のグループでは NULL */
  currentKeyId: string | null
  encryptionStartedAt: Date | null
  migratedAt: Date | null
  /** メンバーが抜けて、鍵の入れ替えを待っている */
  rotationNeededAt: Date | null
}

export function groupEncryptionState(
  group: Pick<GroupEncryption, "encryptionStartedAt" | "migratedAt">
): GroupEncryptionState {
  if (!group.encryptionStartedAt) return "plain"
  return group.migratedAt ? "encrypted" : "switching"
}
