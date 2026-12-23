import { E2EE_SYNC_PROTOCOL_VERSION } from "@/shared/schemas/sync"
import { E2EE_WRITE_REJECTIONS, parseE1Envelope, type E2eeWriteRejection } from "@/shared/schemas/e2ee"
import type { KeySet } from "@/modules/e2ee/domain/repositories/KeySetRepository"

/**
 * 利用者の鍵の状態ごとの、同期の受け付けの規則（#299。design-migration.md の「利用者ごとの状態」）。
 * 状態は、書き込みと同じトランザクションの中で、鍵の組の行をロックして読んだものを渡す
 */

/** 端末の版が古い（ルーターで CLIENT_TOO_OLD にする） */
export class ClientTooOldError extends Error {
  constructor() {
    super("同期のプロトコルの版が古いです")
    this.name = "ClientTooOldError"
  }
}

/** 暗号化を始めた利用者の、`e1.` を知らない版の同期を断る（鍵を準備しただけなら通す） */
export function assertClientVersion(
  keySet: Pick<KeySet, "encryptionStartedAt"> | null,
  protocolVersion: number
): void {
  if (keySet?.encryptionStartedAt && protocolVersion < E2EE_SYNC_PROTOCOL_VERSION) throw new ClientTooOldError()
}

/**
 * 暗号化する列の値を書いてよいか。断るなら理由を返す。値の形と大きさは、先に zod で確かめてある
 * @param groupId 行のグループ（リストの商品は、親のリストのグループ）。NULL なら個人の行
 * @param values 書こうとしている、暗号化する列の値（ない列は undefined か null）
 */
export function rejectEncryptedColumns(
  keySet: Pick<KeySet, "generation" | "authKeyHash" | "migratedAt"> | null,
  groupId: string | null | undefined,
  values: readonly unknown[]
): E2eeWriteRejection | null {
  for (const value of values) {
    if (typeof value !== "string") continue
    const envelope = parseE1Envelope(value)
    if (!envelope) {
      if (!groupId && keySet?.migratedAt) return E2EE_WRITE_REJECTIONS.plaintextRejected
      continue
    }
    if (groupId) return E2EE_WRITE_REJECTIONS.notAllowedInGroup
    if (!keySet) return E2EE_WRITE_REJECTIONS.noKeys
    // 作り直しの後（鍵はまだないが世代は上がった）に、前の鍵の端末が書こうとしたら、世代の違いとして返す。
    // 個人の行にグループの鍵の値（`e1.g`）を書こうとしたときも、個人の鍵で暗号化し直してもらう（#300）
    if (envelope.scope === "group" || envelope.version !== keySet.generation) return E2EE_WRITE_REJECTIONS.keyOutdated
    if (keySet.authKeyHash === null) return E2EE_WRITE_REJECTIONS.noKeys
  }
  return null
}
