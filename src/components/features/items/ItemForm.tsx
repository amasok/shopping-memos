"use client"

import { TEXT_LIMITS } from "@/shared/schemas/limits"
import { Badge, Button, FieldError, LoadingSpinner } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { useToast } from "@/contexts/ToastContext"
import { type ShoppingItem } from "@/lib/db"
import { cn } from "@/lib/utils"
import { extractFirstUrl } from "@/lib/url"
import { OGPPreview } from "./OGPPreview"
import { Check, Minus, Plus, Trash2, Users, X } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { useGroups, useTags, useItemMutations, useTagMutations } from "@/hooks/data"
import { useExclusive } from "@/hooks/useExclusive"
import { useFieldRule } from "@/hooks/useFieldRule"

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
  // 入力の id は ItemSelector と重ならないよう useId で作る（#264）
  const fieldId = useId()
  const nameInputId = `${fieldId}-name`
  const memoInputId = `${fieldId}-memo`
  // 数量・タグは入力が 1 つではないので、見出しを span にして group から指す（#284）
  const quantityLabelId = `${fieldId}-quantity-label`
  const tagsLabelId = `${fieldId}-tags-label`
  const [name, setName] = useState("")
  const [quantity, setQuantity] = useState(1)
  const [memo, setMemo] = useState("")
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([])
  const [selectedGroupId, setSelectedGroupId] = useState<string | undefined>(defaultGroupId)
  // タグの作成を待つ間に共有先が変わったかを見るため、今の共有先を控える (#263)
  const selectedGroupIdRef = useRef(selectedGroupId)
  useEffect(() => {
    selectedGroupIdRef.current = selectedGroupId
  }, [selectedGroupId])
  const [isAddingTag, setIsAddingTag] = useState(false)
  const [newTagName, setNewTagName] = useState("")
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  // 書けない名前・メモの理由（#299）
  const nameRule = useFieldRule("itemName")
  const memoRule = useFieldRule("memo")
  const tagRule = useFieldRule("tagName")

  // データの読み書きは hooks を使う（ゲストはゲスト DB、ログイン中はユーザー DB と同期）
  const { groups, isLoading: isGroupsLoading } = useGroups()
  const { tags, isLoading: isTagsLoading } = useTags({ groupId: selectedGroupId })
  const { createItem, updateItem, deleteItem } = useItemMutations()
  const { showError } = useToast()
  const { createTag } = useTagMutations()
  const { run: exclusive } = useExclusive()

  const isEditing = !!item
  const isLoading = isTagsLoading || (user && isGroupsLoading)

  // アイテムが変更されたらフォームをリセット（レンダリング中に同期）
  const [prevItemId, setPrevItemId] = useState<string | null | undefined>(undefined)
  const currentItemId = item?.id ?? null
  if (currentItemId !== prevItemId) {
    setPrevItemId(currentItemId)
    if (item) {
      setName(item.name)
      setQuantity(item.quantity)
      setMemo(item.memo ?? "")
      setSelectedTagIds(item.tagIds)
      setSelectedGroupId(item.groupId)
    } else {
      setName("")
      setQuantity(1)
      setMemo("")
      setSelectedTagIds([])
      setSelectedGroupId(defaultGroupId)
    }
    setIsAddingTag(false)
    setNewTagName("")
    setShowDeleteConfirm(false)
    nameRule.clear()
    memoRule.clear()
    tagRule.clear()
  }

  // 追加するタグの入力を閉じる
  const closeTagInput = () => {
    setIsAddingTag(false)
    setNewTagName("")
    tagRule.clear()
  }

  const handleQuantityChange = (delta: number) => {
    setQuantity((prev) => Math.min(TEXT_LIMITS.quantityMax, Math.max(1, prev + delta)))
  }

  // 共有先のグループを変えたら、前のグループのタグを外す。
  // タグはグループ (または個人) ごとのもので、選んでいたタグは前のグループのものだけ。
  // 残すと、画面に出ない別のグループのタグを付けたまま保存してしまう (#263)
  // 編集では共有先を変えられない (サーバー・ローカルファーストの更新は groupId を受け取らない) ので、切り替えさせない
  const handleGroupChange = (groupId: string | undefined) => {
    if (isEditing || groupId === selectedGroupId) return
    setSelectedGroupId(groupId)
    setSelectedTagIds([])
    closeTagInput()
  }

  const handleTagToggle = (tagId: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(tagId) ? prev.filter((id) => id !== tagId) : [...prev, tagId]
    )
  }

  const handleAddTag = async () => {
    const trimmed = newTagName.trim()
    if (!trimmed) return

    // 同じグループ（または個人）の既存タグをチェック
    const existing = tags?.find((t) => t.name === trimmed && t.groupId === selectedGroupId)
    if (existing) {
      if (!selectedTagIds.includes(existing.id)) {
        setSelectedTagIds((prev) => [...prev, existing.id])
      }
    } else {
      if (!tagRule.check(trimmed)) return
      // 新しいタグを作成（同じグループに紐付け）
      const groupIdAtCreate = selectedGroupId
      let newTag: Awaited<ReturnType<typeof createTag>> | null
      try {
        // 作り終わる前にもう一度押されても、同じ名前のタグを 2 つ作らない (#388)
        newTag = await exclusive(() => createTag({ name: trimmed, groupId: groupIdAtCreate }))
        if (newTag === null) return
      } catch (error) {
        // 入力欄は残し、押し直せるようにする (#259)
        console.error("Failed to create tag:", error)
        showError("タグを追加できませんでした")
        return
      }
      // 作っている間に共有先を切り替えたら、前のグループのタグは選ばない (#263)
      if (selectedGroupIdRef.current !== groupIdAtCreate) return
      setSelectedTagIds((prev) => [...prev, newTag.id])
    }

    closeTagInput()
  }

  const handleSubmit = async (e: React.FormEvent, continueAdding = false) => {
    e.preventDefault()
    if (!name.trim()) return
    // 両方の欄の理由を一度に出す
    const nameOk = nameRule.check(name.trim())
    const memoOk = memoRule.check(memo.trim())
    if (!nameOk || !memoOk) return

    setIsSubmitting(true)
    // 保存中に利用者が次のアイテムを入力することがあるため、送った値を控えておく
    const submitted = { name, quantity, memo }

    try {
      if (isEditing && item) {
        await updateItem({
          id: item.id,
          name: name.trim(),
          quantity,
          memo: memo.trim() || undefined,
          tagIds: selectedTagIds,
          groupId: selectedGroupId,
        })
      } else {
        await createItem({
          name: name.trim(),
          quantity,
          memo: memo.trim() || undefined,
          tagIds: selectedTagIds,
          groupId: selectedGroupId,
        })
      }
      onSaved?.()

      if (continueAdding) {
        // フォームをリセットして続ける（タグは維持）
        // 送った値のままの項目だけ消す（保存中に入力された内容は残す）
        setName((cur) => (cur === submitted.name ? "" : cur))
        setQuantity((cur) => (cur === submitted.quantity ? 1 : cur))
        setMemo((cur) => (cur === submitted.memo ? "" : cur))
        setIsSubmitting(false)
      } else {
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

  const isValid = name.trim().length > 0

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-8">
        <LoadingSpinner />
      </div>
    )
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6" data-testid="item-form">
      {/* 商品名 */}
      <div>
        <label
          htmlFor={nameInputId}
          className="mb-2 block text-base font-semibold text-gray-900"
        >
          商品名
        </label>
        <input
          id={nameInputId}
          type="text"
          maxLength={TEXT_LIMITS.itemName}
          value={name}
          onChange={(e) => {
            setName(e.target.value)
            nameRule.clear()
          }}
          placeholder="例: 牛乳"
          autoFocus
          autoComplete="off"
          data-testid="item-name-input"
          {...nameRule.inputProps}
          className={cn(
            "w-full rounded-lg border-2 border-gray-300 px-4 py-3",
            "text-lg font-semibold text-gray-900",
            "placeholder:font-normal placeholder:text-gray-400",
            "focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20",
            "aria-invalid:border-red-500"
          )}
        />
        <FieldError id={nameRule.errorId} message={nameRule.error} />
      </div>

      {/* 数量 */}
      <div>
        <span id={quantityLabelId} className="mb-2 block text-base font-semibold text-gray-900">
          数量
        </span>
        <div
          role="group"
          aria-labelledby={quantityLabelId}
          className="flex items-center gap-4"
        >
          <button
            type="button"
            onClick={() => handleQuantityChange(-1)}
            disabled={quantity <= 1}
            className={cn(
              "flex h-12 w-12 items-center justify-center rounded-full",
              "border-2 border-gray-300 text-gray-700",
              "transition-colors hover:bg-gray-100",
              "disabled:border-gray-200 disabled:text-gray-300"
            )}
            aria-label="数量を減らす"
            data-testid="quantity-decrease"
          >
            <Minus className="h-5 w-5" strokeWidth={2.5} />
          </button>
          <span className="min-w-[56px] text-center text-3xl font-bold text-gray-900" aria-live="polite" data-testid="quantity-display">
            {quantity}
          </span>
          <button
            type="button"
            onClick={() => handleQuantityChange(1)}
            className={cn(
              "flex h-12 w-12 items-center justify-center rounded-full",
              "border-2 border-gray-300 text-gray-700",
              "transition-colors hover:bg-gray-100"
            )}
            aria-label="数量を増やす"
            data-testid="quantity-increase"
          >
            <Plus className="h-5 w-5" strokeWidth={2.5} />
          </button>
        </div>
      </div>

      {/* メモ */}
      <div>
        <label
          htmlFor={memoInputId}
          className="mb-2 block text-base font-semibold text-gray-900"
        >
          メモ（任意）
        </label>
        <textarea
          id={memoInputId}
          maxLength={TEXT_LIMITS.memo}
          value={memo}
          onChange={(e) => {
            setMemo(e.target.value)
            memoRule.clear()
          }}
          placeholder="例: 低脂肪タイプ"
          rows={2}
          data-testid="item-memo-input"
          {...memoRule.inputProps}
          className={cn(
            "w-full rounded-lg border-2 border-gray-300 px-4 py-3",
            "text-base font-medium text-gray-900",
            "placeholder:font-normal placeholder:text-gray-400",
            "focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20",
            "aria-invalid:border-red-500",
            "resize-none"
          )}
        />
        <FieldError id={memoRule.errorId} message={memoRule.error} />
        {extractFirstUrl(memo) && (
          <OGPPreview url={extractFirstUrl(memo)!} fallback="link" />
        )}
      </div>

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

      {/* タグ選択 */}
      <div>
        <span id={tagsLabelId} className="mb-2 block text-base font-semibold text-gray-900">
          タグ
        </span>
        <div
          role="group"
          aria-labelledby={tagsLabelId}
          className="flex flex-wrap gap-2"
        >
          {tags?.map((tag) => {
            const isSelected = selectedTagIds.includes(tag.id)
            return (
              <button
                key={tag.id}
                type="button"
                onClick={() => handleTagToggle(tag.id)}
                aria-pressed={isSelected}
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-4 py-2 text-sm font-medium transition-colors",
                  "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2",
                  isSelected
                    ? "bg-blue-600 text-white"
                    : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                )}
              >
                {/* 色だけに頼らず、選んでいる印を出す（#284） */}
                {isSelected && <Check className="h-3.5 w-3.5" strokeWidth={3} aria-hidden="true" />}
                {tag.name}
              </button>
            )
          })}
          {!isAddingTag && (
            <button
              type="button"
              onClick={() => setIsAddingTag(true)}
              className={cn(
                "flex items-center gap-1 rounded-full px-4 py-2 text-sm font-medium",
                "border-2 border-dashed border-gray-300 text-gray-500",
                "transition-colors hover:border-gray-400 hover:text-gray-700",
                "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
              )}
            >
              <Plus className="h-4 w-4" strokeWidth={2.5} />
              追加
            </button>
          )}
        </div>

        {isAddingTag && (
          <div className="mt-3 flex items-center gap-2">
            <input
              type="text"
              value={newTagName}
              maxLength={TEXT_LIMITS.tagName}
              onChange={(e) => {
                setNewTagName(e.target.value)
                tagRule.clear()
              }}
              placeholder="新しいタグ名"
              autoFocus
              {...tagRule.inputProps}
              className={cn(
                "flex-1 rounded-lg border-2 border-gray-300 px-3 py-2 text-sm",
                "font-medium text-gray-900",
                "focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20",
                "aria-invalid:border-red-500"
              )}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault()
                  handleAddTag()
                }
                if (e.key === "Escape") closeTagInput()
              }}
            />
            <button
              type="button"
              onClick={handleAddTag}
              disabled={!newTagName.trim()}
              className={cn(
                "rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white",
                "transition-colors hover:bg-blue-700",
                "disabled:bg-gray-300 disabled:text-gray-500"
              )}
            >
              追加
            </button>
            <button
              type="button"
              onClick={closeTagInput}
              className="flex h-9 w-9 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100"
              aria-label="キャンセル"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        )}
        <FieldError id={tagRule.errorId} message={tagRule.error} />

        {selectedTagIds.length > 0 && (
          <div className="mt-3 flex items-center gap-2">
            <span className="text-sm text-gray-600">選択中:</span>
            <div className="flex flex-wrap gap-1">
              {selectedTagIds.map((tagId) => {
                const tag = tags?.find((t) => t.id === tagId)
                return tag ? (
                  <Badge key={tagId} variant="primary">
                    {tag.name}
                  </Badge>
                ) : null
              })}
            </div>
          </div>
        )}
      </div>

      {/* ボタン */}
      <div className="space-y-3 pt-2">
        {allowContinue && !isEditing ? (
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              className="flex-1 text-base font-semibold"
              disabled={!isValid || isSubmitting}
              onClick={(e) => handleSubmit(e, true)}
              data-testid="item-add-continue"
            >
              追加して続ける
            </Button>
            <Button
              type="submit"
              className="flex-1 text-base font-semibold"
              disabled={!isValid || isSubmitting}
              data-testid="item-add-close"
            >
              {isSubmitting ? "保存中..." : "追加して閉じる"}
            </Button>
          </div>
        ) : (
          <Button
            type="submit"
            className="w-full text-lg font-semibold"
            disabled={!isValid || isSubmitting}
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
