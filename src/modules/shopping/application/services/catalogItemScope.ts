import { and, inArray, isNotNull, isNull, type SQL } from "drizzle-orm"
import { items } from "@/infrastructure/db/drizzle/schema"
import { scopeCondition, type DbExecutor } from "@/infrastructure/db/ownership"
import type { OwnerScope } from "@/shared/domain/ownerScope"
import { fieldNotNewerThan, notDeleted, touchFields } from "@/infrastructure/db/syncColumns"

// 所有スコープの型と純粋な判定（OwnerScope・isSameScope）は src/shared/domain/ownerScope.ts、
// DB を使う判定は src/infrastructure/db/ownership.ts に 1 つだけ置く（#101・#179）。ここからは再エクスポートしない（#151）

/** リストの所有スコープ（共通の OwnerScope と同じ） */
export type ListScope = OwnerScope

/**
 * リストと同じスコープのカタログアイテムに限定する WHERE 条件
 *
 * 端末から届いた ID でカタログアイテムを書き換える処理は、
 * 必ずこの条件を付けて他ユーザー・他グループのアイテムを対象外にすること。
 * スコープが特定できない場合（所有者なしの個人リスト）は何にも一致しない。
 * 論理削除済みのアイテムは対象外（#62 O3b）
 */
export function catalogItemScopeCondition(scope: ListScope): SQL {
  return and(scopeCondition(items, scope), notDeleted(items)) as SQL
}

/**
 * 選んだ未購入のカタログアイテムを購入済みにする（#179・179b）。スコープの外・論理削除済み・購入済みのアイテムは、ID を渡しても変えない
 * @param opTime sync.push の複合操作の時刻（UTC・ミリ秒の ISO。#62 O4b）。渡すと、purchasedAt の時刻がそれより新しい
 *   アイテムは変えず（フィールド単位の LWW）、purchasedAt のキーをその時刻にする
 * @returns 実際に更新したカタログアイテムID
 */
export async function markItemsPurchased(
  executor: DbExecutor,
  scope: ListScope,
  ids: readonly string[],
  now: Date,
  opTime?: string
): Promise<string[]> {
  if (ids.length === 0) return []
  const rows = await executor
    .update(items)
    .set({ purchasedAt: now, ...touchFields(items, ["purchasedAt"], opTime) })
    .where(
      and(
        inArray(items.id, [...ids]),
        isNull(items.purchasedAt),
        catalogItemScopeCondition(scope),
        opTime ? fieldNotNewerThan(items, "purchasedAt", opTime) : undefined
      )
    )
    .returning({ id: items.id })
  return rows.map((r) => r.id)
}

/**
 * 選んだ購入済みのカタログアイテムを未購入に戻す（#179）。スコープの外・論理削除済み・未購入のアイテムは変えない
 * @param opTime sync.push の複合操作の時刻（markItemsPurchased と同じ。#62 O4b）
 * @returns 実際に更新したカタログアイテムID
 */
export async function markItemsUnpurchased(
  executor: DbExecutor,
  scope: ListScope,
  ids: readonly string[],
  opTime?: string
): Promise<string[]> {
  if (ids.length === 0) return []
  const rows = await executor
    .update(items)
    .set({ purchasedAt: null, ...touchFields(items, ["purchasedAt"], opTime) })
    .where(
      and(
        inArray(items.id, [...ids]),
        isNotNull(items.purchasedAt),
        catalogItemScopeCondition(scope),
        opTime ? fieldNotNewerThan(items, "purchasedAt", opTime) : undefined
      )
    )
    .returning({ id: items.id })
  return rows.map((r) => r.id)
}
