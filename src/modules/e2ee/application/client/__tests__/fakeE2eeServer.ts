import { vi } from "vitest"
import { E2EE_COLUMNS, type E2eeTable } from "../../../domain/encryptedColumns"
import { generateDataKey, importAesKey } from "../../../domain/crypto"
import { E2EE_ERRORS, parsePersonalEnvelope } from "@/shared/schemas/e2ee"
import type { DeviceKeys } from "../deviceKeys"
import type { E2eeSessionApi, ServerKeySet } from "../e2eeSession"

/** e2ee ルーターの代わり（同期と移行のテスト用）。鍵の組の状態と、個人の行の値だけをまねる */
export interface ServerRow {
  table: E2eeTable
  id: string
  updatedAt: string
  values: Record<string, string>
}

const failure = (code: string) => Object.assign(new Error(code), { data: { code: "CONFLICT", httpStatus: 409 } })

export function createFakeServer(rows: ServerRow[] = []) {
  const state = {
    keySet: {
      generation: 1,
      ready: true,
      encryptionStartedAt: null,
      migratedAt: null,
      wraps: [],
    } as ServerKeySet | null,
    rows,
    canStart: true,
  }
  const plaintext = () =>
    state.rows
      .map((row) => ({
        ...row,
        values: Object.fromEntries(
          E2EE_COLUMNS[row.table]
            .filter((column) => row.values[column] !== undefined && !parsePersonalEnvelope(row.values[column]))
            .map((column) => [column, row.values[column]])
        ),
      }))
      .filter((row) => Object.keys(row.values).length > 0)
  const api = {
    getKeySet: vi.fn<E2eeSessionApi["getKeySet"]>(async () => state.keySet && { ...state.keySet }),
    startEncryption: vi.fn<E2eeSessionApi["startEncryption"]>(async () => {
      if (!state.keySet?.ready) throw failure(E2EE_ERRORS.noKeys)
      if (!state.keySet.encryptionStartedAt && !state.canStart) throw failure(E2EE_ERRORS.startEncryptionOff)
      state.keySet.encryptionStartedAt ??= new Date()
    }),
    pendingRows: vi.fn<E2eeSessionApi["pendingRows"]>(async ({ limit }) => ({ rows: plaintext().slice(0, limit) })),
    reencrypt: vi.fn<E2eeSessionApi["reencrypt"]>(async ({ rows: sent }) => {
      let updated = 0
      for (const next of sent) {
        const row = state.rows.find((r) => r.id === next.id && r.table === next.table)
        if (!row || row.updatedAt !== next.baseUpdatedAt) continue
        Object.assign(row.values, next.values)
        row.updatedAt += "+"
        updated += 1
      }
      return { updated, skipped: sent.length - updated }
    }),
    completeMigration: vi.fn<E2eeSessionApi["completeMigration"]>(async () => {
      if (plaintext().length > 0) throw failure(E2EE_ERRORS.migrationIncomplete)
      state.keySet!.migratedAt ??= new Date()
    }),
  }
  return { state, api }
}

/** 端末の鍵の代わり。閉じる・替えるを、テストから動かす */
export async function createFakeKeys(version = 1) {
  const newKey = async (v: number) => ({ version: v, key: await importAesKey(generateDataKey()) })
  const state = { key: (await newKey(version)) as Awaited<ReturnType<typeof newKey>> | null, started: false }
  const keys = {
    currentKey: vi.fn(() => state.key),
    readKeySet: vi.fn<DeviceKeys["readKeySet"]>(async () =>
      state.started ? { generation: version, wraps: [], encryptionStarted: true } : null
    ),
    rememberKeySet: vi.fn<DeviceKeys["rememberKeySet"]>(async () => {}),
    discard: vi.fn<DeviceKeys["discard"]>(async () => {
      state.key = null
    }),
  }
  return {
    state,
    keys,
    reopen: async (v = version) => {
      state.key = await newKey(v)
      return state.key
    },
  }
}
