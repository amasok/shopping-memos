"use client"

import type { LocalStore } from "@/infrastructure/local/repository"
import { groupSealingKey } from "@/infrastructure/local/rowCipher"
import type { ShoppingList } from "@/lib/db"
import { GroupKeyWaitingError } from "@/modules/e2ee/application/client/groupKeyring"
import { queryListItems, queryLists } from "./shoppingQueries"
import { useCatalogSource } from "./useCatalogSource"
import { isStoreLoading, useStoreQuery } from "./useStoreQuery"

/**
 * そのスコープに書けるか。リストが 0 件だと解く値がなく、鍵が閉じていても読み終えるので、ここで確かめる。
 * 鍵が閉じていれば KeyClosedError（useStoreQuery が読み込み中にする）。グループの鍵を待っていれば false
 */
function canWriteTo(store: LocalStore, groupId: string | undefined): boolean {
  if (!groupId) {
    store.sealingKey?.()
    return true
  }
  try {
    groupSealingKey(store.groupKeys?.(), groupId)
    return true
  } catch (error) {
    if (error instanceof GroupKeyWaitingError) return false
    throw error
  }
}

const scopeKeyOf = (store: LocalStore, groupId: string | undefined) => `${store.db.name}/${groupId ?? ""}`

export interface AddTargets {
  /** 読み書きする DB とグループの組。替わったら、追加先を選び直す */
  scopeKey: string
  /** 進行中のリスト（今のスコープで読み終えるまでは空） */
  lists: ShoppingList[]
  /** 追加先を決められない（読み終えていない・鍵が閉じている・最初の同期の前・取り込みの前） */
  isLoading: boolean
  /** グループの鍵がまだ届いていないので書けない */
  isWaitingForGroupKey: boolean
  /** リストにある商品の名前。まだ読んでいなければ null */
  namesIn: (listId: string) => ReadonlySet<string> | null
  /** 今の鍵で書けると確かめ終えている */
  isWritable: boolean
}

/** まとめて追加（#493）の追加先。groupId のスコープの進行中のリストと、その商品の名前を読む */
export function useAddTargets({ groupId }: { groupId: string | undefined }): AddTargets {
  const source = useCatalogSource()
  const { store, awaitingMerge, awaitingFirstSync } = source
  const scopeKey = store ? scopeKeyOf(store, groupId) : ""

  const answer = useStoreQuery(
    store,
    async (reader) => {
      const lists = await queryLists(reader, { groupId, status: "in_progress" })
      return {
        store: reader,
        scopeKey: scopeKeyOf(reader, groupId),
        awaitingFirstSync,
        lists,
        canWrite: canWriteTo(reader, groupId),
      }
    },
    [groupId, awaitingFirstSync]
  )
  // useStoreQuery は、条件が替わった直後に前の答えを返す。前のグループのリストや、最初の同期の前の空の一覧を使わない
  const current =
    answer?.scopeKey === scopeKey && answer.awaitingFirstSync === awaitingFirstSync ? answer : undefined
  const lists = current?.lists

  const entries = useStoreQuery(
    lists ? store : null,
    async (reader) => {
      const listIds = (lists ?? []).map((list) => list.id)
      const names = new Map(listIds.map((id) => [id, new Set<string>()]))
      for (const item of await queryListItems(reader, listIds)) names.get(item.listId)?.add(item.name)
      return names
    },
    [lists]
  )

  // 取り込みが終わる前はゲストの DB に書くことになり、ログイン中の画面から見えなくなることがあるので、待つ
  const isLoading = isStoreLoading(source, current) || awaitingMerge
  return {
    scopeKey,
    lists: lists ?? [],
    isLoading,
    isWaitingForGroupKey: !isLoading && current?.canWrite === false,
    namesIn: (listId) => entries?.get(listId) ?? null,
    isWritable: !isLoading && current?.store === store && current?.canWrite === true,
  }
}
