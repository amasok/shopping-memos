import Dexie from "dexie"
import type { ShoppingMemosDB } from "@/lib/db"
import { hasPlaintext, sealRecord } from "@/modules/e2ee/application/client/recordCipher"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import type { SyncPushEntity } from "@/shared/schemas/sync"
import type { Clock } from "./clock"
import { enqueue, type NewOperation } from "./syncQueue"

/**
 * ローカルのリポジトリの土台（offline-support.md「リポジトリ層」。#62 O6）
 *
 * エンティティの書き込みと同期キューへの記録を、1 つのトランザクションで行う（どちらかが失敗したら両方戻る）。
 * updatedAt は補正済みの時刻にする。ゲストではキューに積まない。
 * エンティティごとのリポジトリ（itemRepository など）は O7 / O8 でこの上に作る
 */

export type LocalTableName = "items" | "tags" | "lists" | "listItems"

const ENTITY_OF: Record<LocalTableName, SyncPushEntity> = {
  items: "item",
  tags: "tag",
  lists: "list",
  listItems: "listItem",
}

export interface LocalStore {
  db: ShoppingMemosDB
  clock: Clock
  /** 同期キューに積むか（ログイン中だけ true） */
  queue: boolean
  /**
   * キューに積む個人の値を暗号化する鍵（#299）。まだ暗号化を始めていなければ null（平文で積み、送る前に書き換える）。
   * 始めた後に鍵が閉じていれば例外を投げ、書き込みごと取り消す。端末の DB の行は平文のまま（段階 4 まで）
   */
  sealingKey?: () => ValueKey | null
}

type Row = { id: string; updatedAt?: Date; groupId?: string; listId?: string }

const E2EE_TABLE: Record<LocalTableName, E2eeTable> = {
  items: "items",
  tags: "tags",
  lists: "shopping_lists",
  listItems: "list_items",
}

function table(store: LocalStore, name: LocalTableName) {
  return store.db.table<Row, string>(name)
}

/** 書き込みのトランザクションのテーブル。リストの商品は、個人の行かを親のリストで決めるので lists も入れる */
function tablesFor(store: LocalStore, name: LocalTableName) {
  const tables = [table(store, name), store.db.syncQueue]
  return name === "listItems" ? [...tables, store.db.lists] : tables
}

async function isGroupRow(store: LocalStore, name: LocalTableName, row: Row): Promise<boolean> {
  const scope = name === "listItems" && row.listId ? await store.db.lists.get(row.listId) : row
  return Boolean(scope?.groupId)
}

/**
 * 操作をキューに積む。個人の行の名前・メモ・購入場所は `e1.` にし、グループの行には印を付ける。
 * 呼び出し元のトランザクション（tablesFor を含むもの）の中で呼ぶ。row は操作の対象の行
 */
export async function recordOperation(
  store: LocalStore,
  name: LocalTableName,
  row: Row,
  op: Omit<NewOperation, "entity" | "entityId" | "groupScoped">
): Promise<void> {
  if (!store.queue) return
  const target = { entity: ENTITY_OF[name], entityId: row.id }
  if (await isGroupRow(store, name, row)) return enqueue(store.db, { ...target, ...op, groupScoped: true })
  let { patch } = op
  if (patch && hasPlaintext(E2EE_TABLE[name], patch)) {
    const key = store.sealingKey?.() ?? null
    // 暗号化を待つ間に、IndexedDB のトランザクションが閉じないようにする
    if (key) patch = await Dexie.waitFor(sealRecord(key, E2EE_TABLE[name], row.id, patch))
  }
  await enqueue(store.db, { ...target, ...op, ...(patch ? { patch } : {}) })
}

/** 作成する。patch は sync.push の作成のパッチ（API のフィールド名・JSON の値） */
export async function createRecord<T extends Row>(
  store: LocalStore,
  name: LocalTableName,
  record: Omit<T, "updatedAt">,
  patch: Record<string, unknown>
): Promise<T> {
  const now = store.clock.now()
  const row = { ...record, updatedAt: now } as T
  await store.db.transaction("rw", tablesFor(store, name), async () => {
    await table(store, name).add(row)
    await recordOperation(store, name, row, { type: "create", patch, clientTime: now.toISOString() })
  })
  return row
}

/** 更新する。changes はローカルの値、patch は sync.push の更新のパッチ（変えたフィールドだけ） */
export async function updateRecord<T extends Row>(
  store: LocalStore,
  name: LocalTableName,
  id: string,
  changes: Partial<Omit<T, "id" | "updatedAt">>,
  patch: Record<string, unknown>
): Promise<void> {
  const now = store.clock.now()
  const clientTime = now.toISOString()
  await store.db.transaction("rw", tablesFor(store, name), async () => {
    const updated = await table(store, name).update(id, { ...changes, updatedAt: now })
    const row = updated === 0 ? undefined : await table(store, name).get(id)
    if (!row) throw new Error(`${name} に ${id} がありません`)
    const fieldTimes = Object.fromEntries(Object.keys(patch).map((key) => [key, clientTime]))
    await recordOperation(store, name, row, { type: "update", patch, fieldTimes, clientTime })
  })
}

/** 削除する（ローカルからは消す。サーバーでは論理削除になる）。ローカルにない行は何もしない */
export async function deleteRecord(store: LocalStore, name: LocalTableName, id: string): Promise<void> {
  const clientTime = store.clock.now().toISOString()
  await store.db.transaction("rw", tablesFor(store, name), async () => {
    const row = await table(store, name).get(id)
    if (!row) return
    await table(store, name).delete(id)
    await recordOperation(store, name, row, { type: "delete", clientTime })
  })
}
