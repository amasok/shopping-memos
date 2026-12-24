"use client"

import { TEXT_LIMITS } from "@/shared/schemas/limits"
import { GroupSelector } from "@/components/features/groups/GroupSelector"
import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { BottomSheet, Button, EmptyState, FieldError, LoadingPage, PageContainer } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { useGroup } from "@/contexts/GroupContext"
import { useToast } from "@/contexts/ToastContext"
import { type Tag } from "@/lib/db"
import { cn } from "@/lib/utils"
import { Pencil, Plus, Tag as TagIcon, Trash2, X } from "lucide-react"
import { useState } from "react"
import { useGroups, useTags, useItems, useTagMutations } from "@/hooks/data"
import { useFieldRule } from "@/hooks/useFieldRule"
import { useTagInput } from "@/hooks/useTagInput"

export default function TagsPage() {
  const { user } = useAuth()
  const { selectedGroupId, setSelectedGroupId } = useGroup()
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null)
  const [editingTag, setEditingTag] = useState<Tag | null>(null)
  const [isSheetOpen, setIsSheetOpen] = useState(false)

  // データの読み書きは hooks を使う（ゲストはゲスト DB、ログイン中はユーザー DB と同期）
  const { groups, isLoading: isGroupsLoading } = useGroups()
  const { tags, isLoading: isTagsLoading } = useTags()
  // 削除の確認で出す件数は、紐付く商品をすべて数える (購入済み・進行中のリストに入っているものも含む。#263)
  const { items, isLoading: isItemsLoading } = useItems({ includePurchased: true, includeInActiveLists: true })
  const { updateTag, deleteTag } = useTagMutations()
  const newTag = useTagInput(selectedGroupId, tags)
  const { showError } = useToast()

  const isLoading = isTagsLoading || isItemsLoading || (user && isGroupsLoading)

  // タグごとのアイテム数をカウント
  const tagItemCounts = new Map<string, number>()
  if (tags && items) {
    for (const tag of tags) {
      const count = items.filter((item) => item.tagIds.includes(tag.id)).length
      tagItemCounts.set(tag.id, count)
    }
  }

  const handleDeleteTag = async (id: string) => {
    try {
      await deleteTag(id)
    } catch (error) {
      console.error("Failed to delete tag:", error)
      showError("削除できませんでした")
      return
    }
    setDeleteTarget(null)
  }

  const handleOpenEdit = (tag: Tag) => {
    setEditingTag(tag)
    setIsSheetOpen(true)
  }

  const handleCloseSheet = () => {
    setIsSheetOpen(false)
    setEditingTag(null)
  }

  if (isLoading) {
    return (
      <AppLayout showBottomNav={false}>
        <Header title="タグ管理" showBackButton backHref="/settings" />
        <PageContainer>
          <LoadingPage />
        </PageContainer>
      </AppLayout>
    )
  }

  const hasTags = (tags?.length ?? 0) > 0

  return (
    <AppLayout showBottomNav={false}>
      <Header title="タグ管理" showBackButton backHref="/settings" />
      <PageContainer>
        <div className="space-y-4">
          {/* グループ選択（ログイン時のみ） */}
          {user && (
            <GroupSelector
              selectedGroupId={selectedGroupId}
              groups={groups}
              onGroupChange={setSelectedGroupId}
              label="共有先グループ"
              size="md"
            />
          )}

          {/* 追加ボタン */}
          {!newTag.isOpen ? (
            <Button
              variant="secondary"
              className="w-full"
              onClick={newTag.open}
              data-testid="tag-add-button"
            >
              <Plus className="mr-2 h-5 w-5" />
              タグを追加
            </Button>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                placeholder="新しいタグ名"
                autoFocus
                data-testid="tag-name-input"
                {...newTag.inputProps}
                onKeyDown={newTag.onKeyDown}
                className={cn(
                  "min-w-0 flex-1 rounded-lg border-2 border-gray-300 px-4 py-3",
                  "text-base font-medium text-gray-900",
                  "focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20",
                  "aria-invalid:border-red-500"
                )}
              />
              <Button onClick={newTag.add} disabled={!newTag.canAdd} data-testid="tag-add-submit">
                追加
              </Button>
              <button
                type="button"
                onClick={newTag.close}
                className="flex h-11 w-11 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100"
                aria-label="キャンセル"
              >
                <X className="h-5 w-5" />
              </button>
              <FieldError id={newTag.errorId} message={newTag.error} className="mt-0 w-full" />
            </div>
          )}

          {/* タグ一覧 */}
          {!hasTags ? (
            <EmptyState
              icon={<TagIcon className="h-16 w-16" />}
              title="タグがありません"
              description="タグを作ると買い物が便利になります"
              data-testid="tags-empty-state"
            />
          ) : (
            <ul className="space-y-2" data-testid="tag-list">
              {tags?.map((tag) => {
                const itemCount = tagItemCounts.get(tag.id) ?? 0
                const isDeleteConfirm = deleteTarget === tag.id

                return (
                  <li
                    key={tag.id}
                    className="flex items-center justify-between rounded-xl bg-white p-4 shadow-sm"
                    data-testid={`tag-item-${tag.id}`}
                  >
                    <div className="flex items-center gap-3">
                      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gray-100">
                        <TagIcon className="h-5 w-5 text-gray-600" />
                      </div>
                      <div>
                        <span className="font-semibold text-gray-900">{tag.name}</span>
                        <span className="ml-2 text-sm text-gray-500">
                          ({itemCount}件)
                        </span>
                      </div>
                    </div>

                    {isDeleteConfirm ? (
                      <div className="flex flex-col items-end gap-2">
                        {itemCount > 0 && (
                          <p className="text-xs text-red-600">
                            {itemCount}件の商品に紐付いています
                          </p>
                        )}
                        <div className="flex items-center gap-2">
                          <Button
                            variant="danger"
                            size="sm"
                            onClick={() => handleDeleteTag(tag.id)}
                            data-testid="tag-delete-confirm"
                          >
                            削除
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setDeleteTarget(null)}
                          >
                            キャンセル
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleOpenEdit(tag)}
                          className="flex h-10 w-10 items-center justify-center rounded-full text-gray-400 hover:bg-gray-100 hover:text-blue-500"
                          aria-label={`${tag.name}を編集`}
                          data-testid={`tag-edit-${tag.id}`}
                        >
                          <Pencil className="h-5 w-5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(tag.id)}
                          className="flex h-10 w-10 items-center justify-center rounded-full text-gray-400 hover:bg-gray-100 hover:text-red-500"
                          aria-label={`${tag.name}を削除`}
                          data-testid={`tag-delete-${tag.id}`}
                        >
                          <Trash2 className="h-5 w-5" />
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </PageContainer>

      {/* タグ編集ボトムシート */}
      <BottomSheet
        isOpen={isSheetOpen}
        onClose={handleCloseSheet}
        title="タグを編集"
      >
        <TagEditForm
          tag={editingTag}
          onClose={handleCloseSheet}
          updateTag={updateTag}
        />
      </BottomSheet>
    </AppLayout>
  )
}

// タグ編集フォーム
function TagEditForm({
  tag,
  onClose,
  updateTag,
}: {
  tag: Tag | null
  onClose: () => void
  updateTag: (input: { id: string; name?: string }) => Promise<unknown>
}) {
  const [name, setName] = useState("")
  const [isSubmitting, setIsSubmitting] = useState(false)
  const { showError } = useToast()
  const nameRule = useFieldRule("tagName")

  // 前回のtag.idを追跡して変更時のみ更新（レンダリング中に同期）。
  // 閉じるとタグが外れるので、閉じる途中に同じタグを開き直したときもここで始めの状態に戻る (#388)
  const [prevTagId, setPrevTagId] = useState<string | null>(null)
  const currentTagId = tag?.id ?? null
  if (currentTagId !== prevTagId) {
    setPrevTagId(currentTagId)
    if (tag) {
      setName(tag.name)
      nameRule.clear()
      setIsSubmitting(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!tag || !name.trim()) return
    if (!nameRule.check(name.trim())) return

    setIsSubmitting(true)
    try {
      await updateTag({ id: tag.id, name: name.trim() })
      onClose()
    } catch (error) {
      console.error("Failed to update tag:", error)
      showError("保存できませんでした")
      setIsSubmitting(false)
    }
  }

  const isValid = name.trim().length > 0

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div>
        <label
          htmlFor="tag-name"
          className="mb-2 block text-base font-semibold text-gray-900"
        >
          タグ名
        </label>
        <input
          id="tag-name"
          type="text"
          maxLength={TEXT_LIMITS.tagName}
          value={name}
          onChange={(e) => {
            setName(e.target.value)
            nameRule.clear()
          }}
          autoFocus
          data-testid="tag-edit-name-input"
          {...nameRule.inputProps}
          className={cn(
            "w-full rounded-lg border-2 border-gray-300 px-4 py-3",
            "text-lg font-semibold text-gray-900",
            "focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20",
            "aria-invalid:border-red-500"
          )}
        />
        <FieldError id={nameRule.errorId} message={nameRule.error} />
      </div>

      <Button
        type="submit"
        className="w-full text-lg font-semibold"
        disabled={!isValid || isSubmitting}
        data-testid="tag-edit-submit"
      >
        {isSubmitting ? "更新中..." : "更新"}
      </Button>
    </form>
  )
}
