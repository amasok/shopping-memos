import type { ListItem, ShoppingItem, ShoppingList } from "@/lib/db"
import {
  createRecord,
  deleteRecord,
  newRowId,
  openIn,
  recordOperation,
  sealFor,
  updateRecord,
  writeLocal,
  type LocalStore,
  type WritingStore,
} from "./repository"
import { createItem } from "./catalogRepository"
import { planFinishShopping } from "@/modules/shopping/domain/services/finishShopping"
import { planRevertHistory } from "@/modules/shopping/domain/services/revertHistory"
import {
  selectItemsToDeleteWithList,
  selectItemsToPurchase,
  selectItemsToUnpurchase,
  type CatalogCandidate,
} from "@/modules/shopping/domain/services/catalogMatch"
import { snapshotListItem } from "@/modules/shopping/domain/services/snapshot"
import { uniqueNames, type ListStateValues } from "@/modules/shopping/domain/services/listState"
import { REQUEST_LIMITS } from "@/shared/schemas/limits"
import { UNREADABLE_TEXT } from "@/modules/e2ee/domain/encryptedColumns"
import { assertField, fieldError } from "@/modules/e2ee/domain/fieldRules"

/**
 * 買い物（リスト・リストの商品・履歴）の端末の DB のリポジトリ（#62 O8。openspec の shopping の「端末の DB の…」）
 *
 * ゲスト（queue: false）とローカルファースト（queue: true）の両方がここを通る。どの操作も lists・listItems・items・syncQueue の
 * 1 トランザクションで行う。完了と取り消しは #179 の domain の関数で端末の DB を更新し、キューには複合操作だけを積む（design.md D3）
 */

/**
 * 端末の DB の照合で、候補とリストの両方に入れる固定の所有者（design.md D3）。
 * 端末の DB には自分のスコープの行だけがあるので、スコープは groupId が同じことと同じ。ローカルで作った商品は userId を持たない
 */
const LOCAL_OWNER = "local"

export interface CreateListInput {
  name: string
  groupId?: string | null
  itemIds?: string[]
  tagIds?: string[]
}

export interface AddNewItemToListInput {
  listId: string
  name: string
  quantity?: number
  memo?: string | null
  tagIds?: string[]
}

function tables(store: LocalStore) {
  const { db } = store
  return [db.lists, db.listItems, db.items, db.syncQueue]
}

async function getList(store: LocalStore, listId: string): Promise<ShoppingList> {
  const list = await store.db.lists.get(listId)
  if (!list) throw new Error("リストが見つかりません")
  return list
}

/** 進行中のリストだけに、商品を入れる・外す・チェックできる（sync.push の list_completed と同じ） */
async function getOpenList(store: LocalStore, listId: string): Promise<ShoppingList> {
  const list = await getList(store, listId)
  if (list.status !== "in_progress") throw new Error("完了したリストは変更できません")
  return list
}

/** リストの商品を読める形で読む（どのグループの行かは、親のリストで決める） */
async function readEntries(store: WritingStore, list: ShoppingList): Promise<ListItem[]> {
  const entries = await store.db.listItems.where("listId").equals(list.id).toArray()
  return openIn(store, "listItems", entries, () => list.groupId)
}

/** 名前もメモも読めるか。解けない値（#299）は、ほかの行に写さない */
const isReadable = (item: Pick<ShoppingItem, "name" | "memo">) =>
  item.name !== UNREADABLE_TEXT && item.memo !== UNREADABLE_TEXT

/** スナップショットからリストの商品を作る（キューのパッチは sync.push の listItem の create） */
async function addSnapshot(store: LocalStore, list: ShoppingList, item: Pick<ShoppingItem, "name" | "quantity" | "memo" | "tagIds">) {
  if (!isReadable(item)) throw new Error("読めない値のある商品はリストに入れられません")
  const snap = snapshotListItem(
    { name: item.name, quantity: item.quantity, memo: item.memo, tagIds: item.tagIds },
    { id: list.id, groupId: list.groupId },
    newRowId(store)
  )
  const now = store.clock.now()
  const record: Omit<ListItem, "updatedAt"> = {
    id: snap.id,
    listId: snap.listId,
    name: snap.name,
    quantity: snap.quantity,
    memo: snap.memo ?? undefined,
    tagIds: snap.tagIds,
    groupId: snap.groupId ?? undefined,
    checked: false,
    createdAt: now,
  }
  const patch: Record<string, unknown> = {
    listId: snap.listId,
    name: snap.name,
    quantity: snap.quantity,
    tagIds: snap.tagIds,
    checked: false,
  }
  if (snap.memo !== null) patch.memo = snap.memo
  return createRecord<ListItem>(store, "listItems", record, patch)
}

export async function createList(store: LocalStore, input: CreateListInput): Promise<ShoppingList> {
  assertField("listName", input.name)
  return writeLocal(store, tables(store), async (store) => {
    const now = store.clock.now()
    const groupId = input.groupId ?? undefined
    const patch: Record<string, unknown> = { name: input.name }
    if (groupId) patch.groupId = groupId
    const list = await createRecord<ShoppingList>(
      store,
      "lists",
      { id: newRowId(store), name: input.name, status: "in_progress", groupId, createdAt: now },
      patch
    )

    // 選んだ商品（端末にないものは飛ばし、グループが違えば断る。サーバーの createList と同じ）
    const chosen = (await store.db.items.bulkGet(input.itemIds ?? [])).filter((item) => item !== undefined)
    if (chosen.some((item) => item.groupId !== groupId)) throw new Error("このアイテムをリストに追加する権限がありません")
    for (const item of openIn(store, "items", chosen)) await addSnapshot(store, list, item)

    // タグで選ぶ商品（同じグループ・未購入・どれかのタグ）。読めないものは飛ばす
    if (input.tagIds && input.tagIds.length > 0) {
      const tagIds = input.tagIds
      const tagged = await store.db.items
        .filter((i) => !i.purchasedAt && i.groupId === groupId && i.tagIds.some((t) => tagIds.includes(t)))
        .toArray()
      for (const item of openIn(store, "items", tagged).filter(isReadable)) await addSnapshot(store, list, item)
    }
    return list
  })
}

export async function updateList(store: LocalStore, input: { id: string; name: string }): Promise<void> {
  assertField("listName", input.name)
  await updateRecord<ShoppingList>(store, "lists", input.id, { name: input.name }, { name: input.name })
}

export interface DeleteListOptions {
  /** リストの商品と同じ名前の、リストと同じ groupId の未購入のカタログの商品も消す（179b） */
  deleteCatalogItems?: boolean
}

/**
 * リストを消す（リストの商品も消す）
 * 進行中のリストなら、リストの商品ごとの delete も積む（送る前の create を圧縮で一緒に消すため）。
 * 完了したリストでは積まない（サーバーが list_completed で断るため。リストの delete がまとめて消す。design.md D2）
 * deleteCatalogItems なら、同じトランザクションで、リストと同じ名前の未購入のカタログの商品を先に消す
 * （shopping「リストと同じ名前の未購入の商品も消すリストの削除」。照合はリストの groupId。リストの商品の groupId は使わない）
 */
export async function deleteList(store: LocalStore, listId: string, options: DeleteListOptions = {}): Promise<void> {
  await writeLocal(store, tables(store), async (store) => {
    const list = await store.db.lists.get(listId)
    if (!list) return
    const entries = await store.db.listItems.where("listId").equals(listId).toArray()
    if (options.deleteCatalogItems) {
      const names = uniqueNames(openIn(store, "listItems", entries, () => list.groupId))
      const ids = selectItemsToDeleteWithList(names, await candidatesFor(store, list), listScope(list))
      for (const id of ids) await deleteRecord(store, "items", id)
    }
    if (list.status === "in_progress") {
      for (const entry of entries) await deleteRecord(store, "listItems", entry.id)
    } else {
      await store.db.listItems.bulkDelete(entries.map((e) => e.id))
    }
    await deleteRecord(store, "lists", listId)
  })
}

export async function addItemToList(store: LocalStore, input: { listId: string; itemId: string }): Promise<ListItem> {
  return writeLocal(store, tables(store), async (store) => {
    const list = await getOpenList(store, input.listId)
    const item = await store.db.items.get(input.itemId)
    if (!item) throw new Error("アイテムが見つかりません")
    if (item.groupId !== list.groupId) throw new Error("このアイテムをリストに追加する権限がありません")
    return addSnapshot(store, list, openIn(store, "items", [item])[0])
  })
}

/** 新しい商品をリストに入れる（カタログにも作り、リストから外したときに「買いたいもの」に戻れるようにする） */
export async function addNewItemToList(store: LocalStore, input: AddNewItemToListInput): Promise<ListItem> {
  return writeLocal(store, tables(store), async (store) => {
    const list = await getOpenList(store, input.listId)
    const item = await createItem(store, {
      name: input.name,
      quantity: input.quantity ?? 1,
      memo: input.memo,
      tagIds: input.tagIds ?? [],
      groupId: list.groupId,
    })
    return addSnapshot(store, list, item)
  })
}

/** 追加先のリストに入れられない（端末にない・完了した・画面のグループと違う）。message は利用者に出せる文 */
export class ListNotOpenError extends Error {
  constructor() {
    super("このリストには追加できません。追加先を選び直してください")
    this.name = "ListNotOpenError"
  }
}

export interface AddNamesToListInput {
  names: readonly string[]
  /** 画面で選んでいるグループ（個人なら付けない）。追加先のリストのグループと違えば断る */
  groupId?: string
  /** 進行中のリストか、新しく作るリスト */
  target: { listId: string } | { newListName: string }
}

/**
 * 名前をまとめてリストに入れる（#493。shopping「選んだ行をまとめてリストに入れる」）。1 つでも失敗したら何も書かない。
 * リストと同じグループに、同じ名前の未購入のカタログの商品があれば、それを入れる（二重に作らない）。
 * 2 つ以上あれば、いちばん前に作ったもの。なければカタログにも作る（addNewItemToList と同じ）
 */
export async function addNamesToList(store: LocalStore, input: AddNamesToListInput): Promise<{ listId: string }> {
  const { names, groupId, target } = input
  for (const name of names) assertField("itemName", name)
  return writeLocal(store, tables(store), async (store) => {
    const list =
      "listId" in target
        ? await store.db.lists.get(target.listId)
        : await createList(store, { name: target.newListName, groupId })
    if (!list || list.status !== "in_progress" || list.groupId !== groupId) throw new ListNotOpenError()

    const rows = await store.db.items.filter((i) => i.groupId === groupId && !i.purchasedAt).toArray()
    const catalog = new Map<string, ShoppingItem>()
    // 後に作ったものから入れて、前に作ったもので上書きする
    rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    for (const item of openIn(store, "items", rows).filter(isReadable)) catalog.set(item.name, item)

    for (const name of new Set(names)) {
      const item = catalog.get(name) ?? (await createItem(store, { name, quantity: 1, tagIds: [], groupId }))
      await addSnapshot(store, list, item)
    }
    return { listId: list.id }
  })
}

export async function removeItemFromList(store: LocalStore, listItemId: string): Promise<void> {
  await writeLocal(store, tables(store), async (store) => {
    const entry = await store.db.listItems.get(listItemId)
    if (!entry) return
    await getOpenList(store, entry.listId)
    await deleteRecord(store, "listItems", listItemId)
  })
}

export async function checkItem(store: LocalStore, listItemId: string, checked: boolean): Promise<void> {
  await writeLocal(store, tables(store), async (store) => {
    const entry = await store.db.listItems.get(listItemId)
    if (!entry) throw new Error("アイテムが見つかりません")
    await getOpenList(store, entry.listId)
    await updateRecord<ListItem>(store, "listItems", listItemId, { checked }, { checked })
  })
}

/** 端末の DB の、リストと同じ groupId のカタログの商品（照合の候補）。名前の読めない商品は、別の商品と取り違えるので入れない */
async function candidatesFor(store: WritingStore, list: ShoppingList): Promise<CatalogCandidate[]> {
  const rows = await store.db.items.filter((i) => i.groupId === list.groupId).toArray()
  return openIn(store, "items", rows)
    .filter((i) => i.name !== UNREADABLE_TEXT)
    .map((i) => ({ id: i.id, name: i.name, userId: LOCAL_OWNER, groupId: i.groupId, purchasedAt: i.purchasedAt }))
}

const listScope = (list: ShoppingList) => ({ userId: LOCAL_OWNER, groupId: list.groupId })

/** domain のリストの状態を端末の行にする（端末の DB は null の代わりに undefined を持つ） */
function localListState(state: ListStateValues): Partial<ShoppingList> {
  return {
    status: state.status,
    completedAt: state.completedAt ?? undefined,
    purchasedAt: state.purchasedAt ?? undefined,
    location: state.location ?? undefined,
  }
}

/** リストの状態を書き、updatedAt を更新する（キューには積まない。複合操作が運ぶ） */
async function writeListState(store: WritingStore, list: ShoppingList, state: ListStateValues) {
  const changes = await sealFor(store, "lists", list, { ...localListState(state) })
  await store.db.lists.update(list.id, { ...changes, updatedAt: store.clock.now() })
}

/**
 * 買い物を完了する（shopping「ローカルファーストの買い物の完了」「ゲストの買い物の完了」）
 * ゲストもローカルファーストも、サーバーと同じ規則（チェック 0 件はエラー、照合は未購入だけ。179b）。
 * ローカルファーストはキューに finishShopping を 1 つ積む。patch には、場所と、端末で購入済みにした商品の ID（itemIds）と、
 * 照合に使ったチェック済みのリストの商品の ID（checkedEntryIds）を入れる（sync の版 2。#298）。
 * どちらかが REQUEST_LIMITS.compoundItemIds を超えると、送れない操作になるので完了を断る（ゲストは今のまま）。
 * 場所（画面はリストの名前を渡す）が決まりに合わないときは、完了を止めずに場所だけ付けない（#299。前からある名前のリストのため）
 */
export async function finishShopping(
  store: LocalStore,
  listId: string,
  requestedLocation: string | null | undefined
): Promise<{ historyId: string }> {
  const location = requestedLocation && fieldError("location", requestedLocation) === null ? requestedLocation : null
  await writeLocal(store, tables(store), async (store) => {
    const list = await getList(store, listId)
    const entries = await readEntries(store, list)
    const at = store.clock.now()
    const plan = planFinishShopping({ status: list.status, entries, at, location })
    if (!plan.ok) {
      throw new Error(plan.reason === "no_checked_items" ? "購入済みのアイテムがありません" : "このリストは既に完了しています")
    }

    const purchaseNames = uniqueNames(entries.filter((e) => e.checked))
    const ids = selectItemsToPurchase(purchaseNames, await candidatesFor(store, list), listScope(list))
    const removed = new Set(plan.removeEntryIds)
    const checkedEntryIds = entries.filter((e) => !removed.has(e.id)).map((e) => e.id)
    if (store.queue && (ids.length > REQUEST_LIMITS.compoundItemIds || checkedEntryIds.length > REQUEST_LIMITS.compoundItemIds)) {
      throw new Error("一度に完了できる商品の数を超えています")
    }
    for (const id of ids) await store.db.items.update(id, { purchasedAt: at, updatedAt: at })

    await store.db.listItems.bulkDelete(plan.removeEntryIds)
    await writeListState(store, list, plan.listState)
    const patch = { ...(location ? { location } : {}), itemIds: ids, checkedEntryIds }
    await recordOperation(store, "lists", list, { type: "finishShopping", patch, clientTime: at.toISOString() })
  })
  return { historyId: listId }
}

/**
 * 履歴を取り消す（shopping「端末の DB の履歴の取り消しと削除」）。キューに revertHistory を 1 つ積み、patch の itemIds に
 * 端末で未購入に戻した商品の ID を入れる（sync の版 2。#298）。REQUEST_LIMITS.compoundItemIds を超えると断る（ゲストは今のまま）
 */
export async function revertHistory(store: LocalStore, listId: string): Promise<{ revertedItemIds: string[] }> {
  return writeLocal(store, tables(store), async (store) => {
    const list = await store.db.lists.get(listId)
    if (!list) throw new Error("履歴が見つかりません")
    const entries = await readEntries(store, list)
    const plan = planRevertHistory({ purchasedAt: list.purchasedAt })
    if (!plan.ok) throw new Error("この履歴は既にリストに戻っています")

    const at = store.clock.now()
    const ids = selectItemsToUnpurchase(uniqueNames(entries), await candidatesFor(store, list), listScope(list))
    if (store.queue && ids.length > REQUEST_LIMITS.compoundItemIds) throw new Error("一度に戻せる商品の数を超えています")
    for (const id of ids) await store.db.items.update(id, { purchasedAt: undefined, updatedAt: at })
    await writeListState(store, list, plan.listState)
    await recordOperation(store, "lists", list, { type: "revertHistory", patch: { itemIds: ids }, clientTime: at.toISOString() })
    return { revertedItemIds: ids }
  })
}

/**
 * 履歴を消す（リスト・リストの商品・同じ名前と groupId のカタログの商品）
 * キューにはカタログの商品とリストの delete だけを積む（完了したリストの商品の delete はサーバーが断るため）
 */
export async function deleteHistory(store: LocalStore, listId: string): Promise<void> {
  await writeLocal(store, tables(store), async (store) => {
    const list = await store.db.lists.get(listId)
    if (!list || !list.purchasedAt) throw new Error("履歴が見つかりません")
    const names = new Set((await readEntries(store, list)).map((e) => e.name))
    for (const item of await candidatesFor(store, list)) if (names.has(item.name)) await deleteRecord(store, "items", item.id)
    await deleteList(store, listId)
  })
}
