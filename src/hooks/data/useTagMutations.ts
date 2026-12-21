"use client"

import { useCallback } from "react"
import * as catalogRepository from "@/infrastructure/local/catalogRepository"
import { requireStore, useCatalogSource } from "./useCatalogSource"

type CreateTagInput = {
  name: string
  groupId?: string
}
type UpdateTagInput = Partial<CreateTagInput> & { id: string }

/**
 * タグのCRUD操作フック（#62 O7・O11）
 * 端末の DB のリポジトリ経由で書く（ログイン中はキューに積み、同期を予約する）
 */
export function useTagMutations() {
  const source = useCatalogSource()

  const createTag = useCallback(
    async (input: CreateTagInput) => {
      const tag = await catalogRepository.createTag(requireStore(source), input)
      source.afterWrite()
      return { id: tag.id }
    },
    [source]
  )

  const updateTag = useCallback(
    async (input: UpdateTagInput) => {
      if (input.name !== undefined) {
        await catalogRepository.updateTag(requireStore(source), { id: input.id, name: input.name })
        source.afterWrite()
      }
      return { id: input.id }
    },
    [source]
  )

  // 商品の tagIds からも外す
  const deleteTag = useCallback(
    async (id: string) => {
      await catalogRepository.deleteTag(requireStore(source), id)
      source.afterWrite()
      return { success: true }
    },
    [source]
  )

  return { createTag, updateTag, deleteTag }
}
