import type { ShoppingItem, Tag } from "@/lib/db"
import { assertField } from "@/modules/e2ee/domain/fieldRules"
import { createRecord, deleteRecord, newRowId, updateRecord, writeLocal, type LocalStore } from "./repository"

/**
 * カタログ（商品・タグ）の端末の DB のリポジトリ（#62 O7。openspec の catalog「ローカルファーストの書き込みと同期のキュー」）
 *
 * ゲスト（queue: false）とローカルファースト（queue: true）の両方がここを通る。
 * キューのパッチは sync.push の検証（pushPatches.ts）の範囲にする。
 * 名前とメモは、書く前に fieldRules で確かめる（#299。断ったときは行もキューも変えない）
 */

export interface CreateItemInput {
  name: string
  quantity: number
  memo?: string | null
  tagIds: string[]
  groupId?: string | null
}

export interface UpdateItemInput {
  id: string
  name?: string
  quantity?: number
  memo?: string | null
  tagIds?: string[]
  groupId?: string | null
}

export interface CreateTagInput {
  name: string
  groupId?: string | null
}

/** 値があるフィールドだけを残す（null・undefined は送らない） */
function present<T extends Record<string, unknown>>(values: T): Partial<T> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>
}

export async function createItem(store: LocalStore, input: CreateItemInput): Promise<ShoppingItem> {
  assertField("itemName", input.name)
  assertField("memo", input.memo)
  const now = store.clock.now()
  const record: Omit<ShoppingItem, "updatedAt"> = {
    id: newRowId(store),
    name: input.name,
    quantity: input.quantity,
    memo: input.memo ?? undefined,
    tagIds: [...input.tagIds],
    groupId: input.groupId ?? undefined,
    createdAt: now,
  }
  const patch = present({
    name: input.name,
    quantity: input.quantity,
    memo: input.memo,
    tagIds: [...input.tagIds],
    groupId: input.groupId,
  })
  return createRecord<ShoppingItem>(store, "items", record, patch)
}

/**
 * 商品を更新する
 * - ローカルファースト: name・quantity・tagIds と、値があるときの memo だけを変えて送る
 *   （メモの null は送らない。groupId・purchasedAt は変えない）
 * - ゲスト: 今と同じく、渡されたフィールドをそのまま書く（updatedAt も更新する）。
 *   memo・groupId は、入力にキーがあるときだけ書く（キーが無いのに undefined で書くと Dexie がメモを消す。#256）
 */
export async function updateItem(store: LocalStore, input: UpdateItemInput): Promise<void> {
  const { id, ...fields } = input
  assertField("itemName", fields.name)
  assertField("memo", fields.memo)
  const patch = present({ name: fields.name, quantity: fields.quantity, memo: fields.memo, tagIds: fields.tagIds })
  // ローカルファーストで変えるフィールドがなければ（メモの null だけなど）、行もキューも変えない
  if (store.queue && Object.keys(patch).length === 0) return
  await updateRecord<ShoppingItem>(store, "items", id, store.queue ? (patch as Partial<ShoppingItem>) : guestChanges(fields), patch)
}

function guestChanges(fields: Omit<UpdateItemInput, "id">): Partial<ShoppingItem> {
  const changes = { ...fields } as Partial<ShoppingItem>
  if ("memo" in fields) changes.memo = fields.memo ?? undefined
  if ("groupId" in fields) changes.groupId = fields.groupId ?? undefined
  return changes
}

export async function deleteItem(store: LocalStore, id: string): Promise<void> {
  await deleteRecord(store, "items", id)
}

export async function createTag(store: LocalStore, input: CreateTagInput): Promise<Tag> {
  assertField("tagName", input.name)
  const now = store.clock.now()
  const record: Omit<Tag, "updatedAt"> = {
    id: newRowId(store),
    name: input.name,
    groupId: input.groupId ?? undefined,
    createdAt: now,
  }
  return createRecord<Tag>(store, "tags", record, present({ name: input.name, groupId: input.groupId }))
}

export async function updateTag(store: LocalStore, input: { id: string; name: string }): Promise<void> {
  assertField("tagName", input.name)
  await updateRecord<Tag>(store, "tags", input.id, { name: input.name }, { name: input.name })
}

/**
 * タグを消し、商品の tagIds からも外す（1 トランザクション）
 * 外した商品ごとに update {tagIds} もキューに積む。積まないと、送る前のタグの create + delete が圧縮で両方消えたとき、
 * 送る前の商品のパッチに消えたタグが残り、サーバーで参照の不正として拒否される（design.md D2）
 */
export async function deleteTag(store: LocalStore, id: string): Promise<void> {
  const { db } = store
  await writeLocal(store, [db.tags, db.items, db.syncQueue], async (writing) => {
    await deleteRecord(writing, "tags", id)
    const tagged = await db.items.where("tagIds").equals(id).toArray()
    for (const item of tagged) {
      const tagIds = item.tagIds.filter((tagId) => tagId !== id)
      await updateRecord<ShoppingItem>(writing, "items", item.id, { tagIds }, { tagIds })
    }
  })
}
