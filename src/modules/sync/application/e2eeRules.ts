import { E2EE_SYNC_PROTOCOL_VERSION, GROUP_E2EE_SYNC_PROTOCOL_VERSION } from "@/shared/schemas/sync"
import { E2EE_WRITE_REJECTIONS, parseE1Envelope, type E2eeWriteRejection } from "@/shared/schemas/e2ee"
import { E2EE_COLUMNS, type E2eeColumnValues, type E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import type { GroupEncryption } from "@/modules/e2ee/domain/groupEncryption"
import type { KeySet } from "@/modules/e2ee/domain/repositories/KeySetRepository"

/**
 * 利用者の鍵の状態と、グループの状態ごとの、同期の受け付けの規則（#299・#300。design-migration.md の
 * 「利用者ごとの状態」「グループの状態」）。状態は、書き込みと同じトランザクションの中で、鍵の組の行と
 * グループの行をロックして読んだものを渡す
 */

/** 端末の版が古い（tRPC のミドルウェアで CLIENT_TOO_OLD にする） */
export class ClientTooOldError extends Error {
  constructor() {
    super("同期のプロトコルの版が古いです")
    this.name = "ClientTooOldError"
  }
}

/**
 * 暗号化を始めた利用者の、`e1.` を知らない版の同期を断る（鍵を準備しただけなら通す）。
 * 暗号化したグループに一度でも入った利用者には、`e1.g` を知らない版も断る（グループが消えた後も、個人の行に残るため）
 */
export function assertClientVersion(
  keySet: Pick<KeySet, "encryptionStartedAt" | "groupEncryptedAt"> | null,
  protocolVersion: number
): void {
  if (keySet?.encryptionStartedAt && protocolVersion < E2EE_SYNC_PROTOCOL_VERSION) throw new ClientTooOldError()
  if (keySet?.groupEncryptedAt && protocolVersion < GROUP_E2EE_SYNC_PROTOCOL_VERSION) throw new ClientTooOldError()
}

/** 切り替えの始まったグループの行を、`e1.g` を知らない版に読み書きさせない。メンバーだとわかったグループにだけ使う */
export function assertGroupClientVersion(
  group: Pick<GroupEncryption, "encryptionStartedAt">,
  protocolVersion: number
): void {
  if (group.encryptionStartedAt && protocolVersion < GROUP_E2EE_SYNC_PROTOCOL_VERSION) throw new ClientTooOldError()
}

/** グループの行に書いてよい値か。別のグループの鍵の値も、前の版の鍵の値と区別せずに断る（鍵の有無を漏らさない） */
function rejectGroupColumns(group: GroupEncryption, values: readonly unknown[]): E2eeWriteRejection | null {
  // 抜けた人の知る鍵で、新しい中身を書かない
  if (group.rotationNeededAt) return E2EE_WRITE_REJECTIONS.groupKeyOutdated
  for (const value of values) {
    if (typeof value !== "string") continue
    const envelope = parseE1Envelope(value)
    if (!envelope) {
      if (group.migratedAt) return E2EE_WRITE_REJECTIONS.plaintextRejected
      continue
    }
    if (!group.encryptionStartedAt || envelope.scope === "personal") return E2EE_WRITE_REJECTIONS.notAllowedInGroup
    if (envelope.keyId !== group.currentKeyId) return E2EE_WRITE_REJECTIONS.groupKeyOutdated
  }
  return null
}

/**
 * 暗号化する列の値を書いてよいか。断るなら理由を返す。値の形と大きさは、先に zod で確かめてある
 * @param group 行のグループの状態（リストの商品は、親のリストのグループ）。NULL なら個人の行
 * @param table 書き込む表。見る列は E2EE_COLUMNS で決まる（呼ぶ側で列を並べると、足したときに漏れるため）
 * @param row 書こうとしている行かパッチ（ない列は undefined か null）
 */
export function rejectEncryptedColumns<T extends E2eeTable>(
  keySet: Pick<KeySet, "generation" | "authKeyHash" | "migratedAt"> | null,
  group: GroupEncryption | null,
  table: T,
  row: E2eeColumnValues<T>
): E2eeWriteRejection | null {
  const columns: readonly (typeof E2EE_COLUMNS)[T][number][] = E2EE_COLUMNS[table]
  const values: unknown[] = columns.map((column) => row[column])
  if (group) return rejectGroupColumns(group, values)
  for (const value of values) {
    if (typeof value !== "string") continue
    const envelope = parseE1Envelope(value)
    if (!envelope) {
      if (keySet?.migratedAt) return E2EE_WRITE_REJECTIONS.plaintextRejected
      continue
    }
    if (!keySet) return E2EE_WRITE_REJECTIONS.noKeys
    // 作り直しの後（鍵はまだないが世代は上がった）に、前の鍵の端末が書こうとしたら、世代の違いとして返す。
    // 個人の行にグループの鍵の値（`e1.g`）を書こうとしたときも、個人の鍵で暗号化し直してもらう（#300）
    if (envelope.scope === "group" || envelope.version !== keySet.generation) return E2EE_WRITE_REJECTIONS.keyOutdated
    if (keySet.authKeyHash === null) return E2EE_WRITE_REJECTIONS.noKeys
  }
  return null
}
