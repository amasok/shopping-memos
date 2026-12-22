import { E2EE_ERRORS, E2EE_MIGRATION_BATCH, type E2eeReencryptRow } from "@/shared/schemas/e2ee"
import type { ValueKey } from "../../domain/crypto"
import type { KeySetCopy } from "../../domain/deviceKey"
import type { E2eeTable } from "../../domain/encryptedColumns"
import type { DeviceKeys } from "./deviceKeys"
import { openRecord, sealRecord } from "./recordCipher"

/** サーバーの鍵の組のうち、同期で使う分 */
export interface ServerKeySet {
  generation: number
  ready: boolean
  encryptionStartedAt: Date | string | null
  migratedAt: Date | string | null
  wraps: KeySetCopy["wraps"]
}

interface PlaintextRow {
  table: E2eeTable
  id: string
  updatedAt: string
  values: Record<string, string>
}

/** e2ee ルーターのうち、同期と移行で使う分 */
export interface E2eeSessionApi {
  getKeySet(): Promise<ServerKeySet | null>
  startEncryption(): Promise<unknown>
  pendingRows(input: { limit: number }): Promise<{ rows: PlaintextRow[] }>
  reencrypt(input: { rows: E2eeReencryptRow[] }): Promise<{ updated: number; skipped: number }>
  completeMigration(): Promise<unknown>
}

/** 個人の値を書こうとしたが、鍵が閉じている（message は利用者に出せる文） */
export class KeyClosedError extends Error {
  constructor() {
    super("暗号化の鍵を開いてから、もう一度お試しください")
    this.name = "KeyClosedError"
  }
}

/** 移行が進まない（同じ行が書けない状態が続く）。同期の再試行に任せる */
export class MigrationStalledError extends Error {
  /** 通信はできているので、オフラインとは数えない（SyncEngine の httpStatusOf） */
  readonly data = { httpStatus: 500 }
  constructor() {
    super("データの暗号化が進みませんでした")
    this.name = "MigrationStalledError"
  }
}

/** 続けて 1 行も進まなかったら打ち切る回数 */
const MAX_IDLE_ROUNDS = 3

const codeOf = (error: unknown) => (error instanceof Error ? error.message : null)

/** 端末に置く包みの写し。解除に使わないもの（日時など）は置かない */
export function keySetCopyOf(keySet: ServerKeySet, encryptionStarted = keySet.encryptionStartedAt !== null): KeySetCopy {
  return {
    generation: keySet.generation,
    encryptionStarted,
    wraps: keySet.wraps.map(({ id, kind, ref, target, targetVersion, wrapped }) => ({
      id,
      kind,
      ref,
      target,
      targetVersion,
      wrapped,
    })),
  }
}

/** 送る前に解いて、元の値に戻ることを確かめる（戻せない値でサーバーの行を上書きしないため） */
async function sealForMigration(key: ValueKey, row: PlaintextRow): Promise<E2eeReencryptRow> {
  const values = await sealRecord(key, row.table, row.id, row.values)
  const opened = await openRecord(key, row.table, row.id, values, true)
  for (const [column, value] of Object.entries(row.values)) {
    if (opened[column] !== value) throw new MigrationStalledError()
  }
  return { table: row.table, id: row.id, baseUpdatedAt: row.updatedAt, values } as E2eeReencryptRow
}

/**
 * 利用者 1 人の、データの暗号化の状態と移行（#299 の段階 3。design-migration.md の「移行の進め方」）。
 * 鍵は持たず、使うたびに deviceKeys.currentKey で期限を確かめる
 */
export function createE2eeSession(params: {
  userId: string
  api: E2eeSessionApi
  keys: Pick<DeviceKeys, "currentKey" | "readKeySet" | "rememberKeySet" | "discard">
  /**
   * サーバーの世代を知ったとき、鍵を捨てる前に呼ぶ。端末に残った前の世代の個人の行を片づける（resetCopy.ts の
   * retirePersonalData）。key は、その行を読むための今の鍵
   */
  retire?: (generation: number, key: ValueKey) => Promise<void>
}) {
  const { userId, api, keys, retire } = params
  /** 暗号化が始まっていると知っている世代 */
  let startedGeneration: number | null = null
  let migrated = false
  /** サーバーの状態を確かめ終えた鍵。開き直すと別の鍵になるので、また確かめる */
  let checkedKey: CryptoKey | null = null
  /** 確かめたら、知っている世代の鍵がもう使えなかった */
  let isOutdated = false

  const currentKey = (): ValueKey | null => keys.currentKey(userId)

  /** サーバーの鍵の組を読み、今の鍵が使えるかを確かめる。使えなければ鍵を捨てて null */
  async function check(key: ValueKey): Promise<ServerKeySet | null> {
    const keySet = await api.getKeySet()
    // 失敗したら例外にして、鍵を捨てない（まだ読める行を、読めなくしないため。次の同期でやり直す）
    if (keySet) await retire?.(keySet.generation, key)
    isOutdated = !keySet?.ready || keySet.generation !== key.version
    if (keySet?.ready && keySet.generation === key.version) {
      if (keySet.encryptionStartedAt !== null) startedGeneration = keySet.generation
      migrated = keySet.migratedAt !== null
      checkedKey = key.key
      return keySet
    }
    checkedKey = null
    if (currentKey()?.key === key.key) await keys.discard(userId)
    if (keySet) await keys.rememberKeySet(userId, keySet.generation, keySet.ready ? keySetCopyOf(keySet) : null)
    return null
  }

  return {
    currentKey,

    /** 前に暗号化を始めたかを、端末の写しから読む（オフラインで開いたとき、平文で積まないため） */
    async load(): Promise<void> {
      const copy = await keys.readKeySet(userId)
      if (copy?.encryptionStarted) startedGeneration = copy.generation
    },

    /**
     * 端末の DB とキューに入れる値を暗号化する鍵。まだ暗号化を始めていなければ null（平文で入れ、同期の前に書き換える）。
     * 始めた後に鍵が閉じていれば、平文を入れないよう KeyClosedError
     */
    sealingKey(): ValueKey | null {
      if (startedGeneration === null) return null
      const key = currentKey()
      if (!key) throw new KeyClosedError()
      return key.version === startedGeneration ? key : null
    },

    /**
     * 鍵が閉じているときの同期で使う世代（値は `e1.` のまま送り、受ける）。鍵が開いている・暗号化を始めたと知らない・
     * 作り直されたと知っているときは null（同期しない）
     */
    closedGeneration(): number | null {
      return currentKey() || isOutdated ? null : startedGeneration
    },

    /**
     * 同期を始める前に呼ぶ。暗号化を始めて、送る値の扱いを返す。鍵が閉じている・使えないときは null。
     * sealing が false なのは、サーバーが新しく始めるのを止めているときだけ（平文で同期する）
     */
    async begin(): Promise<{ key: ValueKey; sealing: boolean } | null> {
      const key = currentKey()
      if (!key) return null
      if (checkedKey !== key.key || startedGeneration !== key.version) {
        const keySet = await check(key)
        if (!keySet) return null
        if (startedGeneration !== key.version) {
          try {
            await api.startEncryption()
          } catch (error) {
            if (codeOf(error) === E2EE_ERRORS.startEncryptionOff) return { key, sealing: false }
            throw error
          }
          startedGeneration = key.version
        }
        await keys.rememberKeySet(userId, key.version, keySetCopyOf(keySet, true))
        // 確かめている間に閉じた
        if (currentKey()?.key !== key.key) return null
      }
      return { key, sealing: true }
    },

    /** サーバーの世代が違う・値が古いと断られたときに、鍵を確かめ直す。使えなければ鍵を捨てて false */
    async recheck(): Promise<boolean> {
      const key = currentKey()
      return key !== null && (await check(key)) !== null
    },

    /** 移行済みと知っているか（個人の行の平文を受け入れない） */
    isMigrated: (): boolean => migrated,

    /** サーバーに残った平文の個人の行を暗号化し直す。shouldStop が true になるか鍵が閉じたら、途中で止まる */
    async migrate(shouldStop: () => boolean): Promise<"done" | "paused"> {
      let idle = 0
      while (!migrated) {
        if (shouldStop() || !currentKey()) return "paused"
        const { rows } = await api.pendingRows({ limit: E2EE_MIGRATION_BATCH })
        const key = currentKey()
        if (shouldStop() || !key) return "paused"
        if (rows.length === 0) {
          try {
            await api.completeMigration()
            migrated = true
          } catch (error) {
            // 数える間に平文の行が増えた
            if (codeOf(error) !== E2EE_ERRORS.migrationIncomplete) throw error
            idle += 1
          }
        } else {
          const { updated } = await api.reencrypt({ rows: await Promise.all(rows.map((row) => sealForMigration(key, row))) })
          idle = updated > 0 ? 0 : idle + 1
        }
        if (idle >= MAX_IDLE_ROUNDS) throw new MigrationStalledError()
      }
      return "done"
    },
  }
}

export type E2eeSession = ReturnType<typeof createE2eeSession>
