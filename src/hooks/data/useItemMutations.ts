"use client"

import { useCallback } from "react"
import * as catalogRepository from "@/infrastructure/local/catalogRepository"
import { requireStore, useCatalogSource } from "./useCatalogSource"

type CreateItemInput = {
  /** クライアントで採番した ID（渡さなければリポジトリが採番する） */
  id?: string
  name: string
  quantity: number
  memo?: string
  tagIds: string[]
  groupId?: string
}
type UpdateItemInput = Partial<Omit<CreateItemInput, "id">> & { id: string }

/**
 * アイテムのCRUD操作フック（#62 O7・O11）
 * 端末の DB のリポジトリ経由で書く（ログイン中はキューに積み、同期を予約する）
 */
export function useItemMutations() {
  const source = useCatalogSource()

  const createItem = useCallback(
    async (input: CreateItemInput) => {
      const item = await catalogRepository.createItem(requireStore(source), input)
      source.afterWrite()
      return { id: item.id }
    },
    [source]
  )

  const updateItem = useCallback(
    async (input: UpdateItemInput) => {
      await catalogRepository.updateItem(requireStore(source), input)
      source.afterWrite()
      return { id: input.id }
    },
    [source]
  )

  const deleteItem = useCallback(
    async (id: string) => {
      await catalogRepository.deleteItem(requireStore(source), id)
      source.afterWrite()
      return { success: true }
    },
    [source]
  )

  return { createItem, updateItem, deleteItem }
}
