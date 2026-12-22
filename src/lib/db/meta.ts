import type { ShoppingMemosDB } from "./index"

/** ユーザー DB の meta テーブルの値（offline-support.md「ユーザー DB の meta テーブル」） */
export interface MetaValues {
  /** sync.pull の次のカーソル */
  cursor: string
  /** サーバーの時刻 - 端末の時刻（ミリ秒） */
  serverTimeOffset: number
  /** 最後に同期した時刻（ISO） */
  lastSyncAt: string
  /** 前回の pull の所属グループの一覧 */
  groupIds: string[]
  /**
   * カーソルを外から捨てた印（送信できなかった変更の破棄で変える。#62 O9 の D8）。
   * 動いている pull は、始めと値が違えばカーソルを書かずに最初から取り直す（古いカーソルを書き戻さないため。別のタブでも効く）
   */
  cursorEpoch: string
  /**
   * 端末の個人の行が、どの世代の鍵のときのものか（#299）。サーバーの世代がこれより進んでいたら、
   * ほかの端末で作り直されていて、端末の個人の行はサーバーにない（retirePersonalData が片づける）
   */
  dataGeneration: number
  /**
   * 鍵が閉じている間に、個人の行の平文を受けて入れずに飛ばした印（#299 の段階 4）。カーソルを進めるのと同じ
   * トランザクションで付ける。鍵が開いたら、カーソルを捨てて最初から取り直す（SyncEngine）
   */
  heldPlaintext: boolean
}

export type MetaKey = keyof MetaValues

export async function getMeta<K extends MetaKey>(database: ShoppingMemosDB, key: K): Promise<MetaValues[K] | undefined> {
  const record = await database.meta.get(key)
  return record?.value as MetaValues[K] | undefined
}

export async function setMeta<K extends MetaKey>(database: ShoppingMemosDB, key: K, value: MetaValues[K]): Promise<void> {
  await database.meta.put({ key, value })
}

export async function deleteMeta(database: ShoppingMemosDB, key: MetaKey): Promise<void> {
  await database.meta.delete(key)
}
