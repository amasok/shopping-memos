"use client"

import { useCallback } from "react"
import * as shoppingRepository from "@/infrastructure/local/shoppingRepository"
import { requireStore, useCatalogSource } from "./useCatalogSource"

type CreateListInput = {
  name: string
  groupId?: string
  itemIds?: string[]
  tagIds?: string[]
}

type AddItemToListInput = {
  listId: string
  itemId: string
}

type AddNewItemToListInput = {
  listId: string
  name: string
  quantity?: number
  memo?: string
  tagIds?: string[]
}

/**
 * 買い物リストのCRUD操作フック（#62 O8・O11）
 * 端末の DB のリポジトリ経由で書く（ログイン中はキューに積み、同期を予約する）
 */
export function useListMutations() {
  const source = useCatalogSource()

  // リスト作成
  const createList = useCallback(
    async (input: CreateListInput) => {
      const list = await shoppingRepository.createList(requireStore(source), input)
      source.afterWrite()
      return { id: list.id }
    },
    [source]
  )

  // リスト更新
  const updateList = useCallback(
    async (input: { id: string; name?: string }) => {
      if (input.name !== undefined) {
        await shoppingRepository.updateList(requireStore(source), { id: input.id, name: input.name })
        source.afterWrite()
      }
      return { id: input.id }
    },
    [source]
  )

  // リスト削除（deleteCatalogItems: リストと同じ名前の未購入のカタログの商品も消す。179b）
  const deleteList = useCallback(
    async (id: string, options: shoppingRepository.DeleteListOptions = {}) => {
      const deleteCatalogItems = options.deleteCatalogItems ?? false
      await shoppingRepository.deleteList(requireStore(source), id, { deleteCatalogItems })
      source.afterWrite()
      return { success: true }
    },
    [source]
  )

  // リストにアイテム追加（既存アイテムを追加）
  const addItemToList = useCallback(
    async (input: AddItemToListInput) => {
      await shoppingRepository.addItemToList(requireStore(source), input)
      source.afterWrite()
      return { success: true }
    },
    [source]
  )

  // リストに新規アイテム追加（直接入力）
  const addNewItemToList = useCallback(
    async (input: AddNewItemToListInput) => {
      await shoppingRepository.addNewItemToList(requireStore(source), input)
      source.afterWrite()
      return { success: true }
    },
    [source]
  )

  // 名前をまとめてリストに入れる（まとめて追加。#493）
  const addNamesToList = useCallback(
    async (input: shoppingRepository.AddNamesToListInput) => {
      const result = await shoppingRepository.addNamesToList(requireStore(source), input)
      source.afterWrite()
      return result
    },
    [source]
  )

  // リストからアイテム削除
  const removeItemFromList = useCallback(
    async (listItemId: string) => {
      await shoppingRepository.removeItemFromList(requireStore(source), listItemId)
      source.afterWrite()
      return { success: true }
    },
    [source]
  )

  // アイテムのチェック状態切り替え
  const checkItem = useCallback(
    async (listItemId: string, checked: boolean) => {
      await shoppingRepository.checkItem(requireStore(source), listItemId, checked)
      source.afterWrite()
      return { success: true }
    },
    [source]
  )

  // 買い物完了
  const finishShopping = useCallback(
    async (listId: string, location?: string) => {
      // ゲストもローカルファーストもサーバーと同じ規則（チェック 0 件はエラー、照合は未購入だけ。179b）
      const result = await shoppingRepository.finishShopping(requireStore(source), listId, location)
      source.afterWrite()
      return result
    },
    [source]
  )

  return {
    createList,
    updateList,
    deleteList,
    addItemToList,
    addNewItemToList,
    addNamesToList,
    removeItemFromList,
    checkItem,
    finishShopping,
  }
}
