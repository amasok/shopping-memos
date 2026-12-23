import { describe, expect, it, vi } from "vitest"
import type { KeySetRepository } from "../../../domain/repositories/KeySetRepository"
import { MigrationService } from "../MigrationService"

const body = Buffer.alloc(40, 7).toString("base64url")

describe("個人の行の暗号化し直し", () => {
  it("グループの鍵の値（e1.g）は、個人の行に書かずに飛ばす（#300）", async () => {
    const reencryptRows = vi.fn(async (rows: readonly unknown[]) => rows.length)
    const keySet = { generation: 1, authKeyHash: "h", encryptionStartedAt: new Date(), migratedAt: null }
    const repository = {
      withLock: (_user: string, _options: object, work: (locked: object) => unknown) => work({ keySet, reencryptRows }),
    } as unknown as KeySetRepository
    const row = (id: string, name: string) => ({ table: "items" as const, id, baseUpdatedAt: "t", values: { name } })
    const personal = row("a", `e1.p1.${body}`)

    const result = await new MigrationService({ repository }).reencrypt("u", [personal, row("b", `e1.gAAAAAAAAAAAAAAA1.${body}`)])

    expect(result).toEqual({ updated: 1, skipped: 1 })
    expect(reencryptRows).toHaveBeenCalledWith([personal])
  })
})
