import { openText, type OpeningGroupKeys, type RowKeys } from "@/infrastructure/local/rowCipher"
import type { ShoppingMemosDB, SyncQueueItem } from "@/lib/db"
import { deleteMeta, setMeta } from "@/lib/db/meta"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import { E2EE_TABLE_OF } from "@/modules/e2ee/domain/encryptedColumns"
import { E2EE_WRITE_REJECTIONS } from "@/shared/schemas/e2ee"
import type { SyncPushOperationType } from "@/shared/schemas/sync"
import { TABLE_OF } from "./applyServerRows"
import { scopeOfOperation } from "./personalValues"

/**
 * 送信できなかった変更（キューの failed）の一覧・説明・破棄（#62 O9 の D8。sync「送信できなかった変更」）
 */

/** 1 件だけで入力ごと拒否された操作の lastError（SyncEngine の push。エラーの文そのものは保存しない） */
export const INVALID_INPUT_ERROR = "invalid_input"

export interface FailedOperationView {
  opId: string
  /** 対象の名前と操作（例: 「牛乳 を追加」） */
  label: string
  /** 拒否の理由を利用者の言葉にしたもの */
  reason: string
}

const NO_NAME = "（名前なし）"

const ACTION_TEXT: Record<SyncPushOperationType, string> = {
  create: "を追加",
  update: "を変更",
  delete: "を削除",
  finishShopping: "の買い物の完了",
  revertHistory: "の取り消し",
}

const REASON_TEXT = new Map<string, string>(Object.entries({
  forbidden: "権限がありません",
  not_found: "ほかの端末で削除されています",
  deleted: "ほかの端末で削除されています",
  list_completed: "買い物が完了したリストです",
  already_completed: "買い物が完了したリストです",
  invalid_reference: "関係するデータが見つかりません",
  invalid_patch: "内容が正しくありません",
  [INVALID_INPUT_ERROR]: "内容が正しくありません",
  // 暗号化した値の拒否（#299）
  [E2EE_WRITE_REJECTIONS.keyOutdated]: "暗号化の鍵が新しくなりました。この変更は送れません",
  [E2EE_WRITE_REJECTIONS.groupKeyOutdated]: "グループの暗号化の鍵が新しくなりました。この変更は送れません",
  [E2EE_WRITE_REJECTIONS.notAllowedInGroup]: "グループのデータは暗号化して送れません",
  [E2EE_WRITE_REJECTIONS.noKeys]: "暗号化の鍵が準備されていません",
  [E2EE_WRITE_REJECTIONS.plaintextRejected]: "暗号化されていない変更は送れません",
}))

export const UNKNOWN_REASON_TEXT = "サーバーが受け付けませんでした"

/**
 * lastError を固定の表で文言にする。lastError の文字列そのものは出さない。
 * duplicate の再送は「rejected:<理由>」の形で届くので、前の「rejected:」を外して引く
 */
export function describeFailureReason(lastError: string | undefined): string {
  if (!lastError) return UNKNOWN_REASON_TEXT
  const key = lastError.startsWith("rejected:") ? lastError.slice("rejected:".length) : lastError
  return REASON_TEXT.get(key) ?? UNKNOWN_REASON_TEXT
}

function nameOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

function isCheckOnly(op: SyncQueueItem): boolean {
  if (op.entity !== "listItem" || op.type !== "update" || !op.patch) return false
  const keys = Object.keys(op.patch)
  return keys.length === 1 && keys[0] === "checked"
}

/**
 * 対象の名前（パッチの name、なければ端末の行の name、それもなければ「（名前なし）」）＋操作。
 * 名前が `e1.` なら、行のスコープ（groupId。個人の行なら空）に合う鍵で解き、解けなければ「（読めない値）」にする（#299・#300）
 */
export async function describeOperation(
  op: SyncQueueItem,
  rowName?: unknown,
  keys: RowKeys = { personal: null, groups: null },
  groupId?: string
): Promise<string> {
  const stored = nameOf(op.patch?.name) ?? nameOf(rowName)
  const cell = { table: E2EE_TABLE_OF[op.entity], column: "name", rowId: op.entityId } as const
  const name = stored ? await openText(keys, groupId, cell, stored) : NO_NAME
  const action = isCheckOnly(op) ? "のチェック" : ACTION_TEXT[op.type]
  return `${name} ${action}`
}

/** キューの failed を積んだ順に読み、表示の形にする。key は開いている個人の鍵（閉じていれば null）、groups はグループの鍵束 */
export async function listFailedOperations(
  db: ShoppingMemosDB,
  key: ValueKey | null = null,
  groups: OpeningGroupKeys | null = null
): Promise<FailedOperationView[]> {
  const failed = (await db.syncQueue.where("status").equals("failed").toArray()).sort((a, b) => a.seq - b.seq)
  return Promise.all(
    failed.map(async (op) => {
      const row = (await db.table(TABLE_OF[op.entity]).get(op.entityId)) as { name?: unknown } | undefined
      const { groupId } = await scopeOfOperation(db, op)
      const label = await describeOperation(op, row?.name, { personal: key, groups }, groupId)
      return { opId: op.id, label, reason: describeFailureReason(op.lastError) }
    })
  )
}

/**
 * 送信できなかった変更を破棄する。1 つのトランザクションで:
 * 1. 同じ対象（entity と entityId）の操作をキューから全部消す（後に積まれた update などが not_found でまた failed になるため）
 * 2. 作成の変更なら端末の行を消す。リストなら、そのリストの商品の行と、それらの操作も消す
 * 3. カーソルを消す（次の pull を最初から取り、端末の値をサーバーの値に戻す）
 *
 * failed でない（もうない・送信中・未送信）操作は破棄せず false を返す
 */
export async function discardFailedOperation(db: ShoppingMemosDB, opId: string): Promise<boolean> {
  return db.transaction("rw", [db.syncQueue, db.tags, db.items, db.lists, db.listItems, db.meta], async () => {
    const target = await db.syncQueue.get(opId)
    if (!target || target.status !== "failed") return false

    const sameTarget = await db.syncQueue
      .where("entityId")
      .equals(target.entityId)
      .filter((op) => op.entity === target.entity)
      .primaryKeys()
    await db.syncQueue.bulkDelete(sameTarget)

    if (target.type === "create") {
      await db.table(TABLE_OF[target.entity]).delete(target.entityId)
      if (target.entity === "list") {
        const childIds = (await db.listItems.where("listId").equals(target.entityId).primaryKeys()) as string[]
        await db.listItems.bulkDelete(childIds)
        // 端末の行がなくても、そのリストを指す商品の作成の操作は残さない
        const children = new Set(childIds)
        const childOps = await db.syncQueue
          .filter((op) => op.entity === "listItem" && (children.has(op.entityId) || op.patch?.listId === target.entityId))
          .primaryKeys()
        await db.syncQueue.bulkDelete(childOps)
      }
    }

    await deleteMeta(db, "cursor")
    // 動いている pull（ほかのタブも）が古いカーソルを書き戻さないよう、印を変える
    await setMeta(db, "cursorEpoch", crypto.randomUUID())
    return true
  })
}
