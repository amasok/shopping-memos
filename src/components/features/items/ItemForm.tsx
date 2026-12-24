"use client"

import { Button, LoadingSpinner } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { useToast } from "@/contexts/ToastContext"
import { type ShoppingItem } from "@/lib/db"
import { cn } from "@/lib/utils"
import { extractFirstUrl } from "@/lib/url"
import { ItemMemoField, ItemNameField, ItemQuantityField, ItemTagField } from "./ItemFields"
import { OGPPreview } from "./OGPPreview"
import { useItemFields } from "./useItemFields"
import { Trash2, Users } from "lucide-react"
import { useState } from "react"
import { useGroups, useTags, useItemMutations } from "@/hooks/data"

export interface ItemFormProps {
  item?: ShoppingItem | null
  onClose: () => void
  onSaved?: () => void
  onDeleted?: () => void
  allowContinue?: boolean
  defaultGroupId?: string
}

export function ItemForm({ item, onClose, onSaved, onDeleted, allowContinue = false, defaultGroupId }: ItemFormProps) {
  const { user } = useAuth()
  const [selectedGroupId, setSelectedGroupId] = useState<string | undefined>(defaultGroupId)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)

  // データの読み書きは hooks を使う（ゲストはゲスト DB、ログイン中はユーザー DB と同期）
  const { groups, isLoading: isGroupsLoading } = useGroups()
  const { tags, isLoading: isTagsLoading } = useTags({ groupId: selectedGroupId })
  const { createItem, updateItem, deleteItem } = useItemMutations()
  const { showError } = useToast()
  const fields = useItemFields(selectedGroupId, tags)

  const isEditing = !!item
  const isLoading = isTagsLoading || (user && isGroupsLoading)

  // アイテムが変更されたらフォームをリセット（レンダリング中に同期）
  const [prevItemId, setPrevItemId] = useState<string | null | undefined>(undefined)
  const currentItemId = item?.id ?? null
  if (currentItemId !== prevItemId) {
    setPrevItemId(currentItemId)
    fields.reset(item ?? undefined)
    fields.tagInput.close()
    setSelectedGroupId(item ? item.groupId : defaultGroupId)
    setShowDeleteConfirm(false)
    // シートを閉じる途中に開き直されると、前の保存の印が残ったままここに来る (#388)
    setIsSubmitting(false)
  }

  // 共有先のグループを変えたら、前のグループのタグを外す。
  // タグはグループ (または個人) ごとのもので、選んでいたタグは前のグループのものだけ。
  // 残すと、画面に出ない別のグループのタグを付けたまま保存してしまう (#263)
  // 編集では共有先を変えられない (サーバー・ローカルファーストの更新は groupId を受け取らない) ので、切り替えさせない
  const handleGroupChange = (groupId: string | undefined) => {
    if (isEditing || groupId === selectedGroupId) return
    setSelectedGroupId(groupId)
    fields.setTagIds([])
    fields.tagInput.close()
  }

  const handleSubmit = async (e: React.FormEvent, continueAdding = false) => {
    e.preventDefault()
    if (!fields.hasName || !fields.check()) return

    setIsSubmitting(true)
    // 保存中に利用者が次のアイテムを入力することがあるため、送った値を控えておく
    const submitted = { name: fields.name, quantity: fields.quantity, memo: fields.memo }

    try {
      const input = { ...fields.values, groupId: selectedGroupId }
      if (isEditing && item) {
        await updateItem({ id: item.id, ...input })
      } else {
        await createItem(input)
      }
      onSaved?.()

      if (continueAdding) {
        // フォームをリセットして続ける（タグは維持）
        // 送った値のままの項目だけ消す（保存中に入力された内容は残す）
        fields.setName((cur) => (cur === submitted.name ? "" : cur))
        fields.setQuantity((cur) => (cur === submitted.quantity ? 1 : cur))
        fields.setMemo((cur) => (cur === submitted.memo ? "" : cur))
        setIsSubmitting(false)
      } else {
        // 閉じる途中 (300ms) に開き直されても次の商品を入れられるよう、空に戻しておく。
        // 名前が空なら押せないので、閉じる途中の二重の追加にもならない。編集は、商品が外れたときに上で戻す (#388)
        if (!isEditing) {
          fields.reset()
          fields.tagInput.close()
          setSelectedGroupId(defaultGroupId)
          setIsSubmitting(false)
        }
        onClose()
      }
    } catch (error) {
      console.error("Failed to save item:", error)
      showError("保存できませんでした")
      setIsSubmitting(false)
    }
  }

  const handleDelete = async () => {
    if (!item) return

    setIsSubmitting(true)
    try {
      await deleteItem(item.id)
      onDeleted?.()
      onClose()
    } catch (error) {
      console.error("Failed to delete item:", error)
      showError("削除できませんでした")
      setIsSubmitting(false)
    }
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-8">
        <LoadingSpinner />
      </div>
    )
  }

  const canSubmit = fields.hasName && !isSubmitting
  const memoUrl = extractFirstUrl(fields.memo)

  return (
    <form onSubmit={handleSubmit} className="space-y-6" data-testid="item-form">
      <ItemNameField fields={fields} size="lg" testId="item-name-input" />
      <ItemQuantityField fields={fields} size="lg" testIdPrefix="quantity" />
      <ItemMemoField fields={fields} size="lg" testId="item-memo-input">
        {memoUrl && <OGPPreview url={memoUrl} fallback="link" />}
      </ItemMemoField>

      {/* グループ選択（ログイン時のみ） */}
      {user && groups && groups.length > 0 && (
        <div>
          <label className="mb-2 block text-base font-semibold text-gray-900">
            共有先グループ
          </label>
          {isEditing && (
            <p className="mb-2 text-sm text-gray-500" data-testid="item-group-locked-note">
              共有先は追加するときだけ選べます
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => handleGroupChange(undefined)}
              disabled={isEditing && selectedGroupId !== undefined}
              className={cn(
                "flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium transition-colors",
                "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2",
                "disabled:cursor-not-allowed disabled:opacity-50",
                selectedGroupId === undefined
                  ? "bg-gray-900 text-white"
                  : "bg-gray-100 text-gray-700 hover:bg-gray-200"
              )}
            >
              個人
            </button>
            {groups.map((group) => (
              <button
                key={group.id}
                type="button"
                onClick={() => handleGroupChange(group.id)}
                disabled={isEditing && selectedGroupId !== group.id}
                className={cn(
                  "flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium transition-colors",
                  "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2",
                  "disabled:cursor-not-allowed disabled:opacity-50",
                  selectedGroupId === group.id
                    ? "bg-purple-600 text-white"
                    : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                )}
              >
                <Users className="h-4 w-4" />
                {group.name}
              </button>
            ))}
          </div>
        </div>
      )}

      <ItemTagField fields={fields} size="lg" tags={tags} />

      {/* ボタン */}
      <div className="space-y-3 pt-2">
        {allowContinue && !isEditing ? (
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              className="flex-1 text-base font-semibold"
              disabled={!canSubmit}
              onClick={(e) => handleSubmit(e, true)}
              data-testid="item-add-continue"
            >
              追加して続ける
            </Button>
            <Button
              type="submit"
              className="flex-1 text-base font-semibold"
              disabled={!canSubmit}
              data-testid="item-add-close"
            >
              {isSubmitting ? "保存中..." : "追加して閉じる"}
            </Button>
          </div>
        ) : (
          <Button
            type="submit"
            className="w-full text-lg font-semibold"
            disabled={!canSubmit}
            data-testid="item-submit"
          >
            {isSubmitting ? "保存中..." : isEditing ? "更新" : "追加"}
          </Button>
        )}

        {isEditing && (
          <>
            {!showDeleteConfirm ? (
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(true)}
                className={cn(
                  "flex w-full items-center justify-center gap-2 rounded-lg py-3",
                  "text-red-600 transition-colors hover:bg-red-50"
                )}
                data-testid="item-delete-button"
              >
                <Trash2 className="h-5 w-5" />
                削除
              </button>
            ) : (
              <div className="rounded-lg bg-red-50 p-3" data-testid="item-delete-confirm">
                <p className="mb-3 text-center text-sm font-medium text-red-800">
                  本当に削除しますか？
                </p>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="danger"
                    className="flex-1"
                    onClick={handleDelete}
                    disabled={isSubmitting}
                    data-testid="item-delete-confirm-yes"
                  >
                    削除する
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className="flex-1"
                    onClick={() => setShowDeleteConfirm(false)}
                  >
                    キャンセル
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </form>
  )
}
