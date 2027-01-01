import { z } from "./z"

/**
 * 入力の上限をここに集める。値を変えるときはここだけを直す
 *
 * - TEXT_LIMITS: 文字数・数量。サーバーのスキーマ（item / tag / list / sync）と UI（maxLength・数量ボタン）、
 *   ゲストデータの送信前の整形で共有する（#86）
 * - MERGE_LIMITS: sync.merge でサーバーが受け取る件数（#86）。端末が 1 回に送る件数は MERGE_SEND_LIMITS（#404）
 * - REQUEST_LIMITS: 1 リクエストで発生させられる DB の処理量とデータの大きさ（#72）。
 *   レート制限の主な防御は WAF（#104）に任せる。push とパッチの値は offline-support.md「#72」に合わせる
 * - PASTE_LIMITS: まとめて追加の文の長さと行の数（#493）。Service Worker も使うので、Zod のない pasteLimits.ts に置く
 */
export { PASTE_LIMITS } from "./pasteLimits"

export const TEXT_LIMITS = {
  itemName: 100,
  listName: 100,
  listItemName: 100,
  tagName: 50,
  groupName: 50,
  location: 100,
  memo: 2000,
  quantityMax: 9999,
  /** 表示名（コードポイントで数える。#61 A4） */
  displayName: 50,
} as const

/** マージ入力の上限（巨大なペイロードで DB の容量や処理時間を消費されないようにする） */
export const MERGE_LIMITS = {
  items: 1000,
  tags: 500,
  lists: 500,
  listItems: 1000,
  history: 500,
  tagIdsPerEntity: 50,
} as const

/**
 * 端末が sync.merge の 1 回で送る件数（#404）。サーバーは 1 件ごとに 4〜5 回（商品はタグ 1 つごとにさらに最大 4 回）
 * DB と往復し、受け取る上限（MERGE_LIMITS）まで詰めると 2 万回を超えて 45 秒に収まらないことがあるので、5 分の 1 にする
 */
export const MERGE_SEND_LIMITS = {
  items: 200,
  tags: 100,
  lists: 100,
  listItems: 200,
  history: 100,
} as const

export const REQUEST_LIMITS = {
  /** sync.merge のユーザーごとの 1 時間の回数（#239）。端末は、分けた数がこれを超えないようにする（#404） */
  mergeCallsPerHour: 20,
  /** アイテム・リストに付けるタグ、絞り込みに使うタグの数（merge と同じ値） */
  tagIds: MERGE_LIMITS.tagIdsPerEntity,
  /** リスト作成時に直接指定するアイテムの数 */
  itemIds: 500,
  /** sync.push の 1 リクエストあたりの操作数 */
  pushOperations: 100,
  /** sync.push の 1 操作の fieldTimes のキーの数（どのエンティティもフィールドは 10 個未満） */
  pushFieldTimes: 20,
  /** sync.pull のカーソルの長さ（エンティティごとの位置を入れた base64url。#62 O5） */
  pullCursor: 2000,
  /**
   * sync.push のパッチの JSON の大きさ（バイト）。
   * 最大級のレコード（日本語のメモ 2000 文字・名前 100 文字・タグ 50 件）で約 8.4KB なので、余裕を見て 16KB。
   * merge は要素ごとの検証（未知のキーを取り除く）で足りるので、この上限は使わない
   */
  recordBytes: 16 * 1024,
  /**
   * sync.push の複合操作（買い物の完了・履歴の取り消し）の patch の itemIds・checkedEntryIds の件数（#298）。
   * リストは itemIds（500）件まで作れ、取り消しは同じ名前の購入済みの商品を全部戻すので、余裕を見て 1000
   */
  compoundItemIds: 1000,
  /**
   * sync.push の複合操作の patch の JSON の大きさ（バイト。#298）。UUID は JSON で 39 バイトなので、
   * itemIds と checkedEntryIds の 2000 件で約 78KB。ほかの操作（recordBytes）とは別にする
   */
  compoundRecordBytes: 96 * 1024,
  /**
   * サーバーが受け付ける tRPC の HTTP バッチ 1 回の呼び出し数。
   * クライアント（clientBatchSize）より大きくして、maxItems を持たない古い JS が残っていても 400 にならない余裕を持たせる
   */
  batchSize: 50,
  /** クライアントの httpBatchLink が 1 回にまとめる呼び出し数（maxItems） */
  clientBatchSize: 10,
  /** クライアントの GET のバッチの URL の長さ。超えたら POST に切り替わる（414 を避ける） */
  clientMaxUrlLength: 2000,
  /** tRPC のリクエストボディの大きさ（バイト） */
  bodyBytes: 2 * 1024 * 1024,
  /**
   * sync.merge だけを単独で送るときのボディの大きさ（バイト）。ゲストのデータをまとめて送るため大きくする。
   * Vercel の関数のボディの上限（4.5MB）より少し下にして、アプリ側で 413 として扱う。
   * これを超える量のゲストデータへの根本の対策は、分割送信（#116）
   */
  mergeBodyBytes: 4 * 1024 * 1024,
  /** /api/ogp が受け付ける URL の長さ */
  ogpUrl: 2048,
} as const

/**
 * 文字数の上限に収める。数え方は Zod の `.max()` と同じ UTF-16 の単位。
 * 切る位置がサロゲートペア（絵文字など）の途中なら、1 文字手前で切る
 */
export function clipText(value: string, max: number): string {
  if (value.length <= max) return value
  const lastKept = value.charCodeAt(max - 1)
  const isHighSurrogate = lastKept >= 0xd800 && lastKept <= 0xdbff
  return value.slice(0, isHighSurrogate ? max - 1 : max)
}

/** 数量を、1〜上限の整数に収める */
export function clampQuantity(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(TEXT_LIMITS.quantityMax, Math.max(1, Math.trunc(value)))
}

/** JSON にしたときの UTF-8 のバイト数。JSON にできない値（BigInt・循環参照）は上限超えとして扱う */
export function jsonByteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").length
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/** JSON にしたときの大きさが 1 レコードの上限（既定は recordBytes）以内か */
export function isWithinRecordBytes(value: unknown, limit: number = REQUEST_LIMITS.recordBytes): boolean {
  return jsonByteLength(value) <= limit
}

/** タグの ID の配列。重なった ID は 1 つにする（item_tags の主キーの違反で 500 にしない。#285） */
export const tagIdsSchema = z
  .array(z.string().uuid())
  .max(REQUEST_LIMITS.tagIds, `タグは${REQUEST_LIMITS.tagIds}件までです`)
  .transform((ids) => [...new Set(ids)])

export const quantitySchema = z
  .number()
  .int()
  .min(1, "数量は1以上です")
  .max(TEXT_LIMITS.quantityMax, `数量は${TEXT_LIMITS.quantityMax}以下です`)
