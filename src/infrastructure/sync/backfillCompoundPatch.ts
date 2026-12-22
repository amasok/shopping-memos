import type { ShoppingMemosDB, SyncQueueItem } from "@/lib/db"
import { UNREADABLE_TEXT } from "@/modules/e2ee/domain/encryptedColumns"
import { REQUEST_LIMITS } from "@/shared/schemas/limits"

type OpenRows = <T extends { id: string }>(
  name: "items" | "listItems",
  rows: readonly T[],
  isPersonal: (row: T) => boolean
) => T[]

/**
 * 古い形の複合操作の patch を補う（#298 の D4。shopping「古い形の完了・取り消しの操作を送る前に補う」）
 *
 * sync の版 2 の前のアプリが積んだ finishShopping・revertHistory には itemIds がない。版 2 のサーバーは itemIds のない
 * 完了・取り消しを断るので、送る前にユーザー DB から補う。どちらも今のサーバーの名前の照合と同じか、それより狭い
 * （端末が書き換えた分だけ）。補った値は呼び出し元がキューに書き戻す（再送で中身がぶれないように）
 *
 * - 完了: checkedEntryIds は端末に残っているそのリストの商品（未チェックは完了で消してある）。itemIds は同じ名前・
 *   同じ groupId の、購入日時がその操作の clientTime と同じ商品（その完了で端末が購入済みにしたもの）
 * - 取り消し: itemIds は同じ名前・同じ groupId の、端末で未購入の商品（作成日時の新しい順に上限まで）
 * - リストがユーザー DB にないときは空の配列
 *
 * backfillCompoundPatch は needsCompoundBackfill が true の操作だけに呼ぶ。呼び出し元のトランザクションに
 * lists・listItems・items を含めること。open は、端末の行を読める形にする（ユーザー DB の個人の名前は `e1.`。#299）
 */
export function needsCompoundBackfill(op: SyncQueueItem): boolean {
  return (
    op.entity === "list" &&
    (op.type === "finishShopping" || op.type === "revertHistory") &&
    !Array.isArray(op.patch?.itemIds)
  )
}

/** 補った patch を返す（リストがなければ空の配列） */
export async function backfillCompoundPatch(
  db: ShoppingMemosDB,
  op: SyncQueueItem,
  open: OpenRows
): Promise<Record<string, unknown>> {
  const patch = op.patch ?? {}
  const list = await db.lists.get(op.entityId)
  if (!list) {
    return op.type === "finishShopping" ? { ...patch, itemIds: [], checkedEntryIds: [] } : { ...patch, itemIds: [] }
  }

  const isPersonal = () => !list.groupId
  const entries = open("listItems", await db.listItems.where("listId").equals(list.id).toArray(), isPersonal)
  // 読めない名前（#299）で照合すると、別の商品と取り違える
  const names = new Set(entries.map((e) => e.name).filter((name) => name !== UNREADABLE_TEXT))
  const groupId = list.groupId ?? null
  const sameScope = await db.items.filter((i) => (i.groupId ?? null) === groupId).toArray()
  const sameName = open("items", sameScope, isPersonal).filter((i) => names.has(i.name))
  const limit = REQUEST_LIMITS.compoundItemIds

  if (op.type === "finishShopping") {
    const opTime = Date.parse(op.clientTime)
    const itemIds = sameName.filter((i) => i.purchasedAt != null && timeOf(i.purchasedAt) === opTime).map((i) => i.id)
    return {
      ...patch,
      itemIds: itemIds.slice(0, limit),
      checkedEntryIds: entries.map((e) => e.id).slice(0, limit),
    }
  }

  const itemIds = sameName
    .filter((i) => i.purchasedAt == null)
    .sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt))
    .map((i) => i.id)
  return { ...patch, itemIds: itemIds.slice(0, limit) }
}

/** Dexie の日付（Date のほか、古いデータの文字列もありうる）をミリ秒にする */
function timeOf(value: Date | string | undefined): number {
  return value instanceof Date ? value.getTime() : Date.parse(String(value))
}
