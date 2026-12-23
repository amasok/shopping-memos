import type { Table } from "dexie"
import type { ShoppingMemosDB } from "@/lib/db"
import { getMeta } from "@/lib/db/meta"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { hasPlaintext } from "@/modules/e2ee/application/client/recordCipher"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import type { SyncPushEntity } from "@/shared/schemas/sync"
import type { Clock } from "./clock"
import {
  E2EE_TABLE_OF_ROWS,
  groupSealingKey,
  rowKeysOf,
  WritePlan,
  type GroupOf,
  type LocalReader,
  type LocalTableName,
} from "./rowCipher"
import { enqueue, type NewOperation } from "./syncQueue"

export type { LocalTableName } from "./rowCipher"

/**
 * ローカルのリポジトリの土台（offline-support.md「リポジトリ層」。#62 O6）
 *
 * エンティティの書き込みと同期キューへの記録を、1 つのトランザクションで行う（どちらかが失敗したら両方戻る）。
 * updatedAt は補正済みの時刻にする。ゲストではキューに積まない。
 * エンティティごとのリポジトリ（itemRepository など）は O7 / O8 でこの上に作る。
 * ユーザー DB の個人の行と、暗号化したグループの行は、名前・メモ・購入場所を `e1.` で入れる（#299 の段階 4、#300）。
 * 行を読むときは openIn で解く
 */

const ENTITY_OF: Record<LocalTableName, SyncPushEntity> = {
  items: "item",
  tags: "tag",
  lists: "list",
  listItems: "listItem",
}

export interface LocalStore extends LocalReader {
  db: ShoppingMemosDB
  clock: Clock
  /** 同期キューに積むか（ログイン中だけ true） */
  queue: boolean
  /**
   * 端末の行とキューに入れる個人の値を暗号化する鍵（#299）。まだ暗号化を始めていなければ null（平文で入れ、同期の前に
   * 書き換える）。始めた後に鍵が閉じていれば例外を投げ、書き込みごと取り消す
   */
  sealingKey?: () => ValueKey | null
}

/** 書き込みのトランザクションの中の store（writeLocal が渡す） */
export interface WritingStore extends LocalStore {
  plan: WritePlan
}

type Row = { id: string; updatedAt?: Date; groupId?: string; listId?: string }

function table(store: LocalStore, name: LocalTableName) {
  return store.db.table<Row, string>(name)
}

/** 書き込みのトランザクションのテーブル。リストの商品は、個人の行かを親のリストで決めるので lists も入れる */
function tablesFor(store: LocalStore, name: LocalTableName): Table[] {
  const tables: Table[] = [table(store, name), store.db.syncQueue]
  return name === "listItems" ? [...tables, store.db.lists] : tables
}

const isWriting = (store: LocalStore): store is WritingStore => (store as Partial<WritingStore>).plan !== undefined

/**
 * 書き込みを 1 つのトランザクションでする。中で writeLocal を呼ぶと、外側のトランザクションに入る（外側の tables に、
 * 内側で使うテーブルも入れておく）。
 * body は暗号の処理のためにやり直すことがあるので、DB の外を書き換えない。新しい行の ID は store.plan.nextId() で作る
 */
export async function writeLocal<T>(
  store: LocalStore,
  tables: Table[],
  body: (store: WritingStore) => Promise<T>
): Promise<T> {
  if (isWriting(store)) return body(store)
  const plan = new WritePlan()
  return plan.run(() =>
    store.db.transaction("rw", [...tables, store.db.meta], async () => {
      const result = await body({ ...store, plan })
      plan.assertSealed()
      const generation = plan.sealedWith ? await getMeta(store.db, "dataGeneration") : undefined
      // ほかのタブが、作り直しの後の世代に替えた。前の鍵の値を入れると、解けない行が残る
      if (generation !== undefined && generation > plan.sealedWith!.version) throw new KeyClosedError()
      return result
    })
  )
}

/** 新しい行の ID（writeLocal の中なら、やり直しても同じ ID） */
export const newRowId = (store: LocalStore): string => (isWriting(store) ? store.plan.nextId() : crypto.randomUUID())

/** 端末の行を読める形にする（writeLocal の中で呼ぶ） */
export function openIn<T extends { id: string }>(
  store: WritingStore,
  name: LocalTableName,
  rows: readonly T[],
  groupOf?: GroupOf<T>
): T[] {
  return store.queue ? store.plan.open(rowKeysOf(store), name, rows, groupOf) : [...rows]
}

/** 行のグループ（個人の行なら空）。リストの商品は親のリスト（なければ自分の groupId）で決める */
async function groupIdOf(store: LocalStore, name: LocalTableName, row: Row): Promise<string | undefined> {
  const list = name === "listItems" && row.listId ? await store.db.lists.get(row.listId) : undefined
  return (list ?? row).groupId || undefined
}

/** 行（の一部）を、端末の DB とキューに入れる形にする（writeLocal の中で呼ぶ）。row は対象の行 */
export async function sealFor<T extends Record<string, unknown>>(
  store: WritingStore,
  name: LocalTableName,
  row: Row,
  values: T
): Promise<T> {
  if (!store.queue || !hasPlaintext(E2EE_TABLE_OF_ROWS[name], values)) return values
  const groupId = await groupIdOf(store, name, row)
  const key = groupId ? groupSealingKey(store.groupKeys?.(), groupId) : (store.sealingKey?.() ?? null)
  return key ? store.plan.seal(key, name, row.id, values) : values
}

/**
 * 操作をキューに積む。名前・メモ・購入場所は行のスコープの鍵で `e1.` にし、グループの行には印とグループの ID を付ける。
 * writeLocal の中で呼ぶ。row は操作の対象の行
 */
export async function recordOperation(
  store: WritingStore,
  name: LocalTableName,
  row: Row,
  op: Omit<NewOperation, "entity" | "entityId" | "groupScoped" | "groupId">
): Promise<void> {
  if (!store.queue) return
  const patch = op.patch && (await sealFor(store, name, row, op.patch))
  const groupId = await groupIdOf(store, name, row)
  await enqueue(store.db, {
    entity: ENTITY_OF[name],
    entityId: row.id,
    ...op,
    ...(patch ? { patch } : {}),
    ...(groupId ? { groupScoped: true, groupId } : {}),
  })
}

/** 作成する。patch は sync.push の作成のパッチ（API のフィールド名・JSON の値）。返す行は読める形 */
export async function createRecord<T extends Row>(
  store: LocalStore,
  name: LocalTableName,
  record: Omit<T, "updatedAt">,
  patch: Record<string, unknown>
): Promise<T> {
  return writeLocal(store, tablesFor(store, name), async (writing) => {
    const now = store.clock.now()
    const row = { ...record, updatedAt: now } as T
    await table(store, name).add(await sealFor(writing, name, row, row))
    await recordOperation(writing, name, row, { type: "create", patch, clientTime: now.toISOString() })
    return row
  })
}

/** 更新する。changes はローカルの値、patch は sync.push の更新のパッチ（変えたフィールドだけ） */
export async function updateRecord<T extends Row>(
  store: LocalStore,
  name: LocalTableName,
  id: string,
  changes: Partial<Omit<T, "id" | "updatedAt">>,
  patch: Record<string, unknown>
): Promise<void> {
  await writeLocal(store, tablesFor(store, name), async (writing) => {
    const now = store.clock.now()
    const clientTime = now.toISOString()
    const row = await table(store, name).get(id)
    if (!row) throw new Error(`${name} に ${id} がありません`)
    const sealed = await sealFor(writing, name, row, changes as Record<string, unknown>)
    await table(store, name).update(id, { ...sealed, updatedAt: now })
    const fieldTimes = Object.fromEntries(Object.keys(patch).map((key) => [key, clientTime]))
    await recordOperation(writing, name, row, { type: "update", patch, fieldTimes, clientTime })
  })
}

/** 削除する（ローカルからは消す。サーバーでは論理削除になる）。ローカルにない行は何もしない */
export async function deleteRecord(store: LocalStore, name: LocalTableName, id: string): Promise<void> {
  await writeLocal(store, tablesFor(store, name), async (writing) => {
    const clientTime = store.clock.now().toISOString()
    const row = await table(store, name).get(id)
    if (!row) return
    await table(store, name).delete(id)
    await recordOperation(writing, name, row, { type: "delete", clientTime })
  })
}
