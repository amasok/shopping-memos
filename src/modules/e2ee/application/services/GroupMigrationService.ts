import {
  E2EE_ERRORS,
  ENCRYPTED_COLUMN_BYTE_LIMITS,
  isWithinEncryptedTextLimit,
  parseE1Envelope,
} from "@/shared/schemas/e2ee"
import type { GroupAccess, GroupReencryptRow } from "@/shared/schemas/groupKeys"
import type { GroupKeyRepository, GroupPlaintextRow, LockedGroup } from "../../domain/repositories/GroupKeyRepository"
import { requireGroupAccess, withMemberLock } from "./groupKeyGuards"
import { E2eeError } from "./keySetGuards"

/** 送られた値が、どれも今のグループの鍵の `e1.g` で、列の大きさの上限に収まるか */
function hasOnlyCurrentValues(row: GroupReencryptRow, keyId: string): boolean {
  const limits: Record<string, number> = ENCRYPTED_COLUMN_BYTE_LIMITS[row.table]
  return Object.entries(row.values).every(([column, value]) => {
    if (value === undefined) return true
    const envelope = parseE1Envelope(value)
    return envelope?.scope === "group" && envelope.keyId === keyId && isWithinEncryptedTextLimit(value, limits[column])
  })
}

/** 抜けた人の知る鍵で、新しく書かせない（鍵の入れ替えが先） */
function assertNotWaitingForRotation({ group }: LockedGroup): void {
  if (group.rotationNeededAt) throw new E2eeError(E2EE_ERRORS.groupKeyOutdated)
}

/**
 * 切り替え中のグループの行を、端末が暗号化し直す（#300。design-migration.md の「進め方」）。
 * 今のグループの鍵を持つメンバーなら、だれの端末からでも続けられる
 */
export class GroupMigrationService {
  private readonly now: () => Date

  constructor(private readonly deps: { repository: GroupKeyRepository; now?: () => Date }) {
    this.now = deps.now ?? (() => new Date())
  }

  /** 平文の値が残っている行（論理削除された行も含む）と、グループの名前を limit 件まで返す */
  pendingRows(userId: string, access: GroupAccess, limit: number): Promise<{ rows: GroupPlaintextRow[] }> {
    const lock = { keySets: "none", group: "share" } as const
    return withMemberLock(this.deps.repository, userId, access.groupId, lock, async (locked) => {
      await requireGroupAccess(locked, access)
      return { rows: await locked.findPlaintextRows(limit) }
    })
  }

  /**
   * 端末が暗号化した値を書く。読んだ後に書き換えられた行・このグループの行でないもの・今の鍵でない値は飛ばす。
   * skipped は飛ばした行の数（理由は返さない。残っていれば次の pendingRows にまた出る）
   */
  reencrypt(
    userId: string,
    access: GroupAccess,
    rows: readonly GroupReencryptRow[]
  ): Promise<{ updated: number; skipped: number }> {
    // グループの名前を書くときは、共有のロックから上げるとデッドロックになるので、はじめから FOR UPDATE で取る
    const writesName = rows.some((row) => row.table === "groups")
    const lock = { keySets: "none", group: writesName ? "update" : "share" } as const
    return withMemberLock(this.deps.repository, userId, access.groupId, lock, async (locked) => {
      const { id } = await requireGroupAccess(locked, access)
      assertNotWaitingForRotation(locked)
      const updated = await locked.reencryptRows(rows.filter((row) => hasOnlyCurrentValues(row, id)))
      return { updated, skipped: rows.length - updated }
    })
  }

  /**
   * 平文の行が 0 件なのを、グループへの書き込みを止めたうえで確かめて、切り替え済みにする。何度呼んでもよい。
   * 書き込みはどれもグループの行を共有でロックするので、FOR UPDATE で取れば、途中の書き込みは残っていない
   */
  complete(userId: string, access: GroupAccess): Promise<{ migratedAt: Date }> {
    const lock = { keySets: "none", group: "update" } as const
    return withMemberLock(this.deps.repository, userId, access.groupId, lock, async (locked) => {
      await requireGroupAccess(locked, access)
      const { migratedAt } = locked.group
      if (migratedAt) return { migratedAt }
      assertNotWaitingForRotation(locked)
      if ((await locked.findPlaintextRows(1)).length > 0) throw new E2eeError(E2EE_ERRORS.migrationIncomplete)
      const now = this.now()
      await locked.completeMigration(now)
      return { migratedAt: now }
    })
  }
}
