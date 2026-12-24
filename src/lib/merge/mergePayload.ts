import type { ListItem, ShoppingItem, ShoppingList, Tag } from "@/lib/db"
import { planGuestTagMerge, type NamedTag } from "@/modules/sync/domain/services/planGuestTagMerge"
import { MERGE_SEND_LIMITS, REQUEST_LIMITS, TEXT_LIMITS, clampQuantity, clipText } from "@/shared/schemas/limits"
import { MERGE_LIMITS, type CompleteMergeInput } from "@/shared/schemas/sync"
import { applyTagIdMappings } from "./applyTagIdMappings"
import { hasMergeData, splitMergeData, type MergeEntityKey } from "./splitMergeData"

/**
 * 端末の行から sync.merge の入力を作る（ゲストのデータの取り込みと、作り直しの写しの書き戻しで共用する）
 */

export interface MergeSourceRows {
  tags: readonly Tag[]
  items: readonly ShoppingItem[]
  lists: readonly ShoppingList[]
  listItems: readonly ListItem[]
}

/**
 * 1 回の sync.merge のボディの目安。サーバーの上限（sync.merge 単独で 4MB）より少し小さくして、
 * 見積もりの誤差があっても 413 にならないようにする（#116）
 */
const MERGE_CHUNK_MAX_BYTES = Math.floor(REQUEST_LIMITS.mergeBodyBytes * 0.875)

const clipNullable = (value: string | null | undefined, max: number) =>
  value == null ? null : clipText(value, max)

/**
 * Dexie の日付を ISO 文字列にする。アプリは Date で保存するが、古いデータや別の経路で文字列が入っていても、
 * merge 全体を例外で止めない。不正な値はそのまま送り、サーバーの検証でその 1 件だけがスキップされる（#86）
 */
function toIso(value: unknown): string {
  if (!(value instanceof Date)) return value as string
  // 中身が不正な Date（new Date("x")）は toISOString() が RangeError を投げる。null にすると、null を許す項目
  // （purchasedAt など）で意味が黙って変わるので、"Invalid Date" として送り、サーバーの検証でその 1 件だけをスキップさせる
  return Number.isNaN(value.getTime()) ? String(value) : value.toISOString()
}
function toIsoNullable(value: unknown): string | null {
  return value == null ? null : toIso(value)
}

function toPayload({ tags, items, lists, listItems }: MergeSourceRows) {
  return {
    items: items.map((item) => ({
      id: item.id,
      name: clipText(item.name, TEXT_LIMITS.itemName),
      quantity: clampQuantity(item.quantity),
      memo: clipNullable(item.memo, TEXT_LIMITS.memo),
      tagIds: item.tagIds.slice(0, MERGE_LIMITS.tagIdsPerEntity),
      purchasedAt: toIsoNullable(item.purchasedAt),
      createdAt: toIso(item.createdAt),
    })),
    tags: tags.map((tag) => ({
      id: tag.id,
      name: clipText(tag.name, TEXT_LIMITS.tagName),
      createdAt: toIso(tag.createdAt),
    })),
    lists: lists.map((list) => ({
      id: list.id,
      name: clipText(list.name, TEXT_LIMITS.listName),
      status: list.status,
      createdAt: toIso(list.createdAt),
      completedAt: toIsoNullable(list.completedAt),
      purchasedAt: toIsoNullable(list.purchasedAt),
      location: clipNullable(list.location, TEXT_LIMITS.location),
    })),
    listItems: listItems.map((listItem) => ({
      id: listItem.id,
      listId: listItem.listId,
      name: clipText(listItem.name, TEXT_LIMITS.listItemName),
      quantity: clampQuantity(listItem.quantity),
      memo: clipNullable(listItem.memo, TEXT_LIMITS.memo),
      tagIds: listItem.tagIds.slice(0, MERGE_LIMITS.tagIdsPerEntity),
      checked: listItem.checked,
      createdAt: toIso(listItem.createdAt),
    })),
    // 履歴は lists の purchasedAt が設定されているもの（listId = list.id）
    history: lists
      .filter((list) => !!list.purchasedAt)
      .map((list) => ({
        id: list.id,
        listId: list.id,
        location: clipNullable(list.location, TEXT_LIMITS.location),
        purchasedAt: toIso(list.purchasedAt),
      })),
  } satisfies CompleteMergeInput
}

export type MergeInput = ReturnType<typeof toPayload>

/**
 * 端末の行を、送る形（平文）にする。タグは自分のタグ（名前を解いたもの）と名前で突き合わせ、同じ名前のタグは送らず、
 * 商品・リストの商品のタグをその ID に付け替える（サーバーは名前を読まない。#298 の D5）
 */
export function buildMergePayload(
  rows: MergeSourceRows,
  ownTags: readonly NamedTag[]
): { payload: MergeInput; tagIdMap: Map<string, string> } {
  const payload = toPayload(rows)
  const { tagsToSend, tagIdMap } = planGuestTagMerge(payload.tags, ownTags)
  return { payload: applyTagIdMappings({ ...payload, tags: tagsToSend }, tagIdMap), tagIdMap }
}

/**
 * 件数とボディの上限に収まるように分け、参照される側（タグ → … → 履歴）から順に並べる（#116）。
 * 1 時間の回数を超える量は、やり直しも最初から送るので何度やっても終わらない。そのときだけ、回数に収まるまで
 * 1 回の件数を少しずつ増やす（サーバーが受け取る上限まで。#404）
 */
export function splitMergeInput(payload: MergeInput): MergeInput[] {
  if (!hasMergeData(payload)) return []
  for (const scale of [1, 1.25, 1.5, 2, 3, 4]) {
    const chunks = splitMergeData(payload, { limits: sendLimits(scale), maxBytes: MERGE_CHUNK_MAX_BYTES })
    if (chunks.length <= REQUEST_LIMITS.mergeCallsPerHour) return chunks
  }
  return splitMergeData(payload, { limits: MERGE_LIMITS, maxBytes: MERGE_CHUNK_MAX_BYTES })
}

/** 1 回に送る件数を scale 倍にしたもの（サーバーが受け取る上限まで） */
function sendLimits(scale: number): Record<MergeEntityKey, number> {
  const of = (key: MergeEntityKey) => Math.min(MERGE_LIMITS[key], Math.floor(MERGE_SEND_LIMITS[key] * scale))
  return { tags: of("tags"), items: of("items"), lists: of("lists"), listItems: of("listItems"), history: of("history") }
}
