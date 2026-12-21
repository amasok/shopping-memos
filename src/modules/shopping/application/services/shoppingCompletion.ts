import { and, eq, inArray } from "drizzle-orm"
import { listItems, shoppingLists } from "@/infrastructure/db/drizzle/schema"
import type { DbExecutor } from "@/infrastructure/db/ownership"
import { notDeleted, softDeleteValues, touchFields } from "@/infrastructure/db/syncColumns"
import type { FinishEntry, FinishShoppingPlan } from "../../domain/services/finishShopping"
import type { RevertHistoryPlan } from "../../domain/services/revertHistory"
import { LIST_STATE_FIELDS, type ListStateValues } from "../../domain/services/listState"
import {
  selectItemsToPurchase,
  selectItemsToUnpurchase,
} from "../../domain/services/catalogMatch"
import {
  findScopedCandidatesByNames,
  markItemsPurchased,
  markItemsUnpurchased,
  type ListScope,
} from "./catalogItemScope"

/**
 * 買い物の完了・履歴の取り消しの I/O の手順（#179。design.md D3）
 *
 * sync.push（SyncPushService）がここを通り、規則は domain の純粋関数
 * （planFinishShopping・planRevertHistory・catalogMatch）に任せる。どれもトランザクションの中で呼ぶ
 */

/** 完了・取り消しの対象のリスト（ロック済みの行） */
export interface LockedList {
  id: string
  userId: string | null
  groupId: string | null
  status: string
  purchasedAt: Date | null
}

/** 書き込みの選択肢 */
export interface CompletionWriteOptions {
  /** sync.push の操作の時刻（UTC・ミリ秒の ISO）。渡すと、フィールドの時刻をこの時刻にし、カタログは LWW で書く */
  opTime?: string
}

type OkPlan<P> = Extract<P, { ok: true }>

/** リストの、リストから外していない商品を読む（リストの行をロックしてから呼ぶ） */
export async function readListEntries(tx: DbExecutor, listId: string): Promise<FinishEntry[]> {
  return tx
    .select({ id: listItems.id, name: listItems.name, checked: listItems.checked })
    .from(listItems)
    .where(and(eq(listItems.listId, listId), notDeleted(listItems)))
}

const scopeOf = (list: LockedList): ListScope => ({ userId: list.userId, groupId: list.groupId })

/**
 * リストの状態を書く。fieldModifiedAt の状態のキーは、操作の時刻（なければサーバー時刻）にする
 * @returns 更新した行（使えないリスト・削除済みのリストなら undefined）
 */
async function writeListState(
  tx: DbExecutor,
  listId: string,
  state: ListStateValues,
  options: CompletionWriteOptions
) {
  const [row] = await tx
    .update(shoppingLists)
    .set({ ...state, ...touchFields(shoppingLists, LIST_STATE_FIELDS, options.opTime) })
    .where(
      and(eq(shoppingLists.id, listId), notDeleted(shoppingLists))
    )
    .returning()
  return row
}

/**
 * 買い物の完了の計画を適用する
 * - チェック済みの商品と同じ名前・同じスコープのカタログの商品を購入済みにする（sync.push は LWW）
 * - 未チェックの商品を論理削除する
 * - リストを完了にする
 * @returns 実際に購入済みにしたカタログの商品の ID と、リストを更新できたか
 */
export async function applyFinishPlan(
  tx: DbExecutor,
  list: LockedList,
  plan: OkPlan<FinishShoppingPlan>,
  options: CompletionWriteOptions = {}
): Promise<{ purchasedItemIds: string[]; listUpdated: boolean }> {
  const scope = scopeOf(list)
  const candidates = await findScopedCandidatesByNames(tx, scope, plan.purchaseNames)
  const ids = selectItemsToPurchase(plan.purchaseNames, candidates, scope)
  return applyFinishPlanByIds(tx, list, plan, ids, options)
}

/**
 * 買い物の完了の計画を、選んだカタログの商品の ID で適用する（sync.push の版 2。#298）。名前は読まない
 * - itemIds のうち、リストと同じスコープの、論理削除されていない未購入の商品だけを購入済みにする
 *   （opTime を渡すと LWW。それ以外の ID は何もせず飛ばす）
 * - 未チェックの商品を論理削除し、リストを完了にする（applyFinishPlan と同じ）
 * @returns 実際に購入済みにしたカタログの商品の ID と、リストを更新できたか
 */
export async function applyFinishPlanByIds(
  tx: DbExecutor,
  list: LockedList,
  plan: OkPlan<FinishShoppingPlan>,
  itemIds: readonly string[],
  options: CompletionWriteOptions = {}
): Promise<{ purchasedItemIds: string[]; listUpdated: boolean }> {
  const at = plan.listState.purchasedAt as Date
  const purchasedItemIds = await markItemsPurchased(tx, scopeOf(list), itemIds, at, options.opTime)

  if (plan.removeEntryIds.length > 0) {
    await tx
      .update(listItems)
      .set(softDeleteValues())
      .where(and(inArray(listItems.id, plan.removeEntryIds), eq(listItems.listId, list.id), notDeleted(listItems)))
  }

  const row = await writeListState(tx, list.id, plan.listState, options)
  return { purchasedItemIds, listUpdated: row !== undefined }
}

/**
 * 履歴の取り消しの計画を適用する
 * - リストの商品と同じ名前・同じスコープの購入済みのカタログの商品を未購入に戻す（sync.push は LWW）
 * - リストを進行中に戻す
 * @returns 実際に未購入に戻したカタログの商品の ID と、更新したリストの行（更新できなければ undefined）
 */
export async function applyRevertPlan(
  tx: DbExecutor,
  list: LockedList,
  plan: OkPlan<RevertHistoryPlan>,
  options: CompletionWriteOptions = {}
) {
  const scope = scopeOf(list)
  const candidates = await findScopedCandidatesByNames(tx, scope, plan.revertNames)
  const ids = selectItemsToUnpurchase(plan.revertNames, candidates, scope)
  return applyRevertPlanByIds(tx, list, plan, ids, options)
}

/**
 * 履歴の取り消しの計画を、選んだカタログの商品の ID で適用する（sync.push の版 2。#298）。名前は読まない
 * - itemIds のうち、リストと同じスコープの、論理削除されていない購入済みの商品だけを未購入に戻す
 *   （opTime を渡すと LWW。それ以外の ID は何もせず飛ばす）
 * - リストを進行中に戻す
 * @returns 実際に未購入に戻したカタログの商品の ID と、更新したリストの行（更新できなければ undefined）
 */
export async function applyRevertPlanByIds(
  tx: DbExecutor,
  list: LockedList,
  plan: OkPlan<RevertHistoryPlan>,
  itemIds: readonly string[],
  options: CompletionWriteOptions = {}
) {
  const revertedItemIds = await markItemsUnpurchased(tx, scopeOf(list), itemIds, options.opTime)
  const listRow = await writeListState(tx, list.id, plan.listState, options)
  return { revertedItemIds, listRow }
}

