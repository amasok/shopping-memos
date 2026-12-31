import {
  E2EE_ERRORS,
  ENCRYPTED_COLUMN_BYTE_LIMITS,
  isWithinEncryptedTextLimit,
  parsePersonalEnvelope,
  type E2eeReencryptRow,
} from "@/shared/schemas/e2ee"
import type { KeySetRepository, PlaintextRow } from "../../domain/repositories/KeySetRepository"
import { E2eeError, requireStarted } from "./keySetGuards"

/** 送られた値が、どれも今の世代の `e1.` で、列の大きさの上限に収まるか */
function hasOnlyCurrentValues(row: E2eeReencryptRow, generation: number): boolean {
  const limits: Record<string, number> = ENCRYPTED_COLUMN_BYTE_LIMITS[row.table]
  return Object.entries(row.values).every(
    ([column, value]) =>
      value === undefined ||
      (parsePersonalEnvelope(value)?.version === generation && isWithinEncryptedTextLimit(value, limits[column]))
  )
}

/**
 * 既存の個人の行を、端末が暗号化し直す（#299。design-migration.md の「移行の進め方」）。
 * userId はログイン中の本人のもの。どれも、暗号化を始めた利用者だけが使える
 */
export class MigrationService {
  private readonly now: () => Date

  constructor(private readonly deps: { repository: KeySetRepository; now?: () => Date }) {
    this.now = deps.now ?? (() => new Date())
  }

  /** 平文の値が残っている個人の行（論理削除された行も含む）を limit 件まで返す */
  async pendingRows(userId: string, limit: number): Promise<{ rows: PlaintextRow[] }> {
    const found = await this.deps.repository.find(userId)
    requireStarted({ keySet: found?.keySet ?? null })
    return { rows: await this.deps.repository.findPlaintextRows(userId, limit) }
  }

  /**
   * 端末が暗号化した値を書く。読んだ後に書き換えられた行・本人の個人の行でないもの・今の世代でない値は飛ばす。
   * skipped は飛ばした行の数（理由は返さない。残っていれば次の pendingRows にまた出る）
   */
  async reencrypt(userId: string, rows: readonly E2eeReencryptRow[]): Promise<{ updated: number; skipped: number }> {
    return this.deps.repository.withLock(userId, { create: false, writesSyncRows: true }, async (locked) => {
      const { generation } = requireStarted(locked)
      const updated = await locked.reencryptRows(rows.filter((row) => hasOnlyCurrentValues(row, generation)))
      return { updated, skipped: rows.length - updated }
    })
  }

  /** 平文の行が 0 件なのを、同じ利用者の書き込みを止めたうえで確かめて、移行済みにする。何度呼んでもよい */
  async complete(userId: string): Promise<{ migratedAt: Date }> {
    return this.deps.repository.withLock(userId, { create: false, waitForKeylessWrites: true }, async (locked) => {
      const { migratedAt } = requireStarted(locked)
      if (migratedAt) return { migratedAt }
      if (await locked.hasPlaintextRows()) throw new E2eeError(E2EE_ERRORS.migrationIncomplete)
      const now = this.now()
      await locked.completeMigration(now)
      return { migratedAt: now }
    })
  }
}
