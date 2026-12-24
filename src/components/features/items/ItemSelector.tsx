"use client"

import { TEXT_LIMITS } from "@/shared/schemas/limits"
import { Badge, Button, Checkbox, FieldError } from "@/components/ui"
import type { ShoppingItem, Tag } from "@/lib/db"
import { cn } from "@/lib/utils"
import { useTagMutations } from "@/hooks/data"
import { useExclusive } from "@/hooks/useExclusive"
import { useFieldRule } from "@/hooks/useFieldRule"
import { useToast } from "@/contexts/ToastContext"
import { PartialSubmitError } from "./partialSubmit"
import { Check, Minus, Package, Plus, X } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { withQuantity } from "@/lib/format"

export type NewItemInput = {
  name: string
  quantity: number
  memo?: string
  tagIds: string[]
}

type ItemSelectorProps = {
  /** 選択可能な既存アイテム */
  existingItems: ShoppingItem[]
  /** タグ一覧 */
  tags: Tag[]
  /** グループID（新規アイテム作成時に使用） */
  groupId?: string
  /** 送信時のコールバック */
  onSubmit: (data: {
    selectedItemIds: string[]
    newItems: NewItemInput[]
  }) => Promise<void>
  /** 送信ボタンのラベル（カウント部分は自動で追加） */
  submitLabel?: string
  /** 送信中の表示 */
  submittingLabel?: string
  /** キャンセルボタンを表示するか */
  showCancel?: boolean
  /** キャンセル時のコールバック */
  onCancel?: () => void
  /** 送信に失敗したときの知らせの句（#259。例: 「リストを作成できませんでした」） */
  failurePhrase?: string
  /** 初めから選んでおく商品の ID（existingItems にないものは無視する。#256） */
  initialSelectedIds?: string[]
  /**
   * 何も選ばず何も入力していないときのボタンの文言（#260）。
   * 渡すと 0 件でも押せて空で送る（リストの作成画面の「空のリストを作成」）。渡さなければ押せない
   */
  emptySubmitLabel?: string
}

/** 新規追加アイテム。key は途中の失敗で済んだ分を照らし合わせるための画面の中だけの印（#260） */
type KeyedNewItem = NewItemInput & { key: number }

const toNewItemInput = ({ name, quantity, memo, tagIds }: KeyedNewItem): NewItemInput => ({
  name,
  quantity,
  memo,
  tagIds,
})

/** ids のうち、items にあるものだけ（重ならない） */
function pickExisting(ids: string[], items: ShoppingItem[]): string[] {
  const existing = new Set(items.map((item) => item.id))
  return [...new Set(ids)].filter((id) => existing.has(id))
}

/**
 * アイテム選択コンポーネント
 * 「既存アイテムから選択」と「新規入力」の2つのモードを持つ
 */
export function ItemSelector({
  existingItems,
  tags,
  groupId,
  onSubmit,
  submitLabel = "追加",
  submittingLabel = "追加中...",
  showCancel = false,
  onCancel,
  failurePhrase = "リストに追加できませんでした",
  initialSelectedIds,
  emptySubmitLabel,
}: ItemSelectorProps) {
  // 入力の id は ItemForm と重ならないよう useId で作る（#264）
  const fieldId = useId()
  const nameInputId = `${fieldId}-name`
  const memoInputId = `${fieldId}-memo`
  // 数量・タグは入力が 1 つではないので、見出しを span にして group から指す（#284）
  const quantityLabelId = `${fieldId}-quantity-label`
  const tagsLabelId = `${fieldId}-tags-label`
  const [mode, setMode] = useState<"select" | "new">(
    existingItems.length > 0 ? "select" : "new"
  )
  const [selectedIds, setSelectedIds] = useState<string[]>(() => pickExisting(initialSelectedIds ?? [], existingItems))
  // タブを自分で選んだか（選んでいなければ、一覧が後から届いたときに「買いたいものから」に移る）
  const [modeChosen, setModeChosen] = useState(false)
  const chooseMode = (next: "select" | "new") => {
    setModeChosen(true)
    setMode(next)
  }
  const [filterTagIds, setFilterTagIds] = useState<string[]>([])
  const [newItems, setNewItems] = useState<KeyedNewItem[]>([])
  const nextNewItemKey = useRef(0)

  // 新規入力フォームの状態
  const [name, setName] = useState("")
  const [memo, setMemo] = useState("")
  const [quantity, setQuantity] = useState(1)
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([])
  const [isAddingTag, setIsAddingTag] = useState(false)
  const [newTagName, setNewTagName] = useState("")
  const [isSubmitting, setIsSubmitting] = useState(false)
  // 書けない名前・メモの理由（#299）
  const nameRule = useFieldRule("itemName")
  const memoRule = useFieldRule("memo")
  const tagRule = useFieldRule("tagName")
  const closeTagInput = () => {
    setNewTagName("")
    setIsAddingTag(false)
    tagRule.clear()
  }

  // 選んだ商品を一覧に合わせる（#256。shopping「リストの作成画面の初めの選択」）
  // - 一覧が後から届くときは、初めて空でない一覧が届いたときに 1 回だけ初めの選択を当てる。
  //   そのとき、タブを自分で選んでおらず新規入力に何も入れていなければ「買いたいものから」に移る
  //   （ローカルファーストでは、ログインの確認の間に空の一覧で一度描かれることがある。#62 O9）
  // - 一覧が変わったら（グループを変えたなど）、一覧にない商品を選んだ状態から外す
  const existingKey = existingItems.map((item) => item.id).join("\n")
  const [prevExistingKey, setPrevExistingKey] = useState(existingKey)
  const [initialApplied, setInitialApplied] = useState(existingItems.length > 0)
  if (existingKey !== prevExistingKey) {
    setPrevExistingKey(existingKey)
    if (!initialApplied && existingItems.length > 0) {
      setInitialApplied(true)
      setSelectedIds(pickExisting(initialSelectedIds ?? [], existingItems))
      if (!modeChosen && mode === "new" && name === "" && memo === "" && newItems.length === 0) setMode("select")
    } else {
      const kept = pickExisting(selectedIds, existingItems)
      if (kept.length !== selectedIds.length) setSelectedIds(kept)
    }
  }

  const { createTag } = useTagMutations()
  const { run: exclusive } = useExclusive()
  const { showError } = useToast()

  // タグの作成を待つ間にグループが変わったかを見るため、今のグループを控える (#263)
  const groupIdRef = useRef(groupId)
  useEffect(() => {
    groupIdRef.current = groupId
  }, [groupId])

  // タグでフィルタしたアイテム
  const filteredExistingItems =
    filterTagIds.length === 0
      ? existingItems
      : existingItems.filter((item) =>
          item.tagIds.some((tagId) => filterTagIds.includes(tagId))
        )

  // タグごとのアイテム数
  const tagItemCounts = new Map<string, number>()
  for (const tag of tags) {
    const count = existingItems.filter((item) =>
      item.tagIds.includes(tag.id)
    ).length
    tagItemCounts.set(tag.id, count)
  }

  const handleFilterTagToggle = (tagId: string) => {
    setFilterTagIds((prev) =>
      prev.includes(tagId)
        ? prev.filter((id) => id !== tagId)
        : [...prev, tagId]
    )
  }

  const handleToggleItem = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
    )
  }

  const handleSelectAllVisible = () => {
    const visibleIds = filteredExistingItems.map((item) => item.id)
    setSelectedIds((prev) => {
      const newIds = new Set(prev)
      for (const id of visibleIds) {
        newIds.add(id)
      }
      return Array.from(newIds)
    })
  }

  const handleDeselectAllVisible = () => {
    const visibleIds = new Set(filteredExistingItems.map((item) => item.id))
    setSelectedIds((prev) => prev.filter((id) => !visibleIds.has(id)))
  }

  const handleQuantityChange = (delta: number) => {
    setQuantity((prev) => Math.min(TEXT_LIMITS.quantityMax, Math.max(1, prev + delta)))
  }

  const handleTagToggle = (tagId: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(tagId)
        ? prev.filter((id) => id !== tagId)
        : [...prev, tagId]
    )
  }

  const handleAddTag = async () => {
    const trimmed = newTagName.trim()
    if (!trimmed) return

    // 同じグループ（または個人）の既存タグだけを使う。別のグループのタグを付けない (#263)
    const existing = tags.find((t) => t.name === trimmed && t.groupId === groupId)
    if (existing) {
      if (!selectedTagIds.includes(existing.id)) {
        setSelectedTagIds((prev) => [...prev, existing.id])
      }
    } else {
      if (!tagRule.check(trimmed)) return
      const groupIdAtCreate = groupId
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
      // 作っている間にグループが変わったら、前のグループのタグは選ばない (#263)
      if (newTag && groupIdRef.current === groupIdAtCreate) {
        setSelectedTagIds((prev) => [...prev, newTag.id])
      }
    }

    closeTagInput()
  }

  // 名前が入っていれば、新規入力のフォームの内容を新しい商品にして新規追加アイテムに移す（フォームは空にする）。
  // 書けない名前・メモなら移さずに欄に理由を出し、"invalid" を返す（#299）
  const commitPendingNewItem = (): KeyedNewItem | "invalid" | undefined => {
    const trimmed = name.trim()
    if (!trimmed) return undefined
    const nameOk = nameRule.check(trimmed)
    const memoOk = memoRule.check(memo.trim())
    if (!nameOk || !memoOk) {
      // 理由が見えるように、入力の欄のあるタブに移る
      chooseMode("new")
      return "invalid"
    }

    const item: KeyedNewItem = {
      key: nextNewItemKey.current++,
      name: trimmed,
      quantity,
      memo: memo.trim() || undefined,
      tagIds: selectedTagIds,
    }
    setNewItems((prev) => [...prev, item])

    // フォームをリセット
    setName("")
    setMemo("")
    setQuantity(1)
    setSelectedTagIds([])
    return item
  }

  // 新規アイテムをリストに追加
  const handleAddNewItem = () => {
    commitPendingNewItem()
  }

  // 新規アイテムを削除（送信中は外せない。#260）
  const handleRemoveNewItem = (key: number) => {
    if (isSubmitting) return
    setNewItems((prev) => prev.filter((item) => item.key !== key))
  }

  const hasPendingNewItem = name.trim() !== ""
  const totalCount = selectedIds.length + newItems.length + (hasPendingNewItem ? 1 : 0)
  const canSubmitEmpty = emptySubmitLabel !== undefined

  const handleSubmit = async () => {
    if (isSubmitting) return
    // 名前が入ったままなら、その入力を確定して一緒に送る（#260）
    const pending = commitPendingNewItem()
    if (pending === "invalid") return
    const sentNewItems = pending ? [...newItems, pending] : newItems
    if (selectedIds.length === 0 && sentNewItems.length === 0 && !canSubmitEmpty) return

    setIsSubmitting(true)
    try {
      await onSubmit({
        selectedItemIds: selectedIds,
        newItems: sentNewItems.map(toNewItemInput),
      })
    } catch (error) {
      console.error("Submit failed:", error)
      // 途中まで済んだ分は選択から外す。押し直しで二重に送らないため
      if (error instanceof PartialSubmitError) {
        const done = new Set(error.doneItemIds)
        setSelectedIds((prev) => prev.filter((id) => !done.has(id)))
        // 新しい商品は、送った並びの先頭から済んだ件数ぶんを印で照らし合わせて外す（#260）
        const doneKeys = new Set(sentNewItems.slice(0, error.doneNewItemCount).map((item) => item.key))
        setNewItems((prev) => prev.filter((item) => !doneKeys.has(item.key)))
      }
      showError(failurePhrase)
      setIsSubmitting(false)
    }
  }

  return (
    <div className="space-y-4">
      {/* モード切替タブ */}
      <div className="flex rounded-lg bg-gray-100 p-1">
        <button
          type="button"
          onClick={() => chooseMode("select")}
          data-testid="tab-select"
          className={cn(
            "flex-1 rounded-md px-4 py-2 text-sm font-medium transition-colors",
            mode === "select"
              ? "bg-white text-gray-900 shadow-sm"
              : "text-gray-600 hover:text-gray-900"
          )}
        >
          <Package className="mr-2 inline-block h-4 w-4" />
          買いたいものから
        </button>
        <button
          type="button"
          onClick={() => chooseMode("new")}
          data-testid="tab-new"
          className={cn(
            "flex-1 rounded-md px-4 py-2 text-sm font-medium transition-colors",
            mode === "new"
              ? "bg-white text-gray-900 shadow-sm"
              : "text-gray-600 hover:text-gray-900"
          )}
        >
          <Plus className="mr-2 inline-block h-4 w-4" />
          新規入力
        </button>
      </div>

      {mode === "select" ? (
        <>
          {existingItems.length === 0 ? (
            <div className="py-6 text-center">
              <p className="text-gray-500">買いたいものがありません</p>
              <button
                type="button"
                onClick={() => chooseMode("new")}
                className="mt-2 text-sm font-medium text-blue-600"
              >
                新規入力で追加する
              </button>
            </div>
          ) : (
            <>
              {/* タグフィルタ */}
              {tags.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setFilterTagIds([])}
                    className={cn(
                      "min-h-11 min-w-11 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                      filterTagIds.length === 0
                        ? "bg-gray-900 text-white"
                        : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                    )}
                  >
                    すべて
                  </button>
                  {tags.map((tag) => {
                    const isSelected = filterTagIds.includes(tag.id)
                    const itemCount = tagItemCounts.get(tag.id) ?? 0
                    return (
                      <button
                        key={tag.id}
                        type="button"
                        onClick={() => handleFilterTagToggle(tag.id)}
                        disabled={itemCount === 0}
                        className={cn(
                          "min-h-11 min-w-11 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                          "disabled:cursor-not-allowed disabled:opacity-50",
                          isSelected
                            ? "bg-blue-600 text-white"
                            : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                        )}
                      >
                        {tag.name}({itemCount})
                      </button>
                    )
                  })}
                </div>
              )}

              {filteredExistingItems.length === 0 ? (
                <div className="py-4 text-center">
                  <p className="text-sm text-gray-500">
                    該当する商品がありません
                  </p>
                </div>
              ) : (
                <>
                  {/* 一括選択ボタン */}
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      className="flex-1 text-xs"
                      onClick={handleSelectAllVisible}
                      data-testid="select-all"
                      disabled={
                        filteredExistingItems.every((item) =>
                          selectedIds.includes(item.id)
                        )
                      }
                    >
                      表示中をすべて選択
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      className="flex-1 text-xs"
                      onClick={handleDeselectAllVisible}
                      data-testid="deselect-all"
                      disabled={
                        !filteredExistingItems.some((item) =>
                          selectedIds.includes(item.id)
                        )
                      }
                    >
                      表示中をすべて解除
                    </Button>
                  </div>

                  <ul className="space-y-2" data-testid="existing-items-list">
                    {filteredExistingItems.map((item) => {
                      const isSelected = selectedIds.includes(item.id)
                      return (
                        <li
                          key={item.id}
                          className={cn(
                            "rounded-lg bg-gray-50 p-3",
                            isSelected && "bg-blue-50"
                          )}
                        >
                          <Checkbox
                            checked={isSelected}
                            onChange={() => handleToggleItem(item.id)}
                            label={withQuantity(item.name, item.quantity)}
                          />
                          {item.memo && (
                            <p className="ml-7 mt-1 text-xs text-gray-500">{item.memo}</p>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                </>
              )}
            </>
          )}
        </>
      ) : (
        <div className="space-y-4">
          {/* 商品名 */}
          <div>
            <label
              htmlFor={nameInputId}
              className="mb-2 block text-sm font-semibold text-gray-900"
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

          {/* メモ */}
          <div>
            <label
              htmlFor={memoInputId}
              className="mb-2 block text-sm font-semibold text-gray-900"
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
          </div>

          {/* 数量 */}
          <div>
            <span id={quantityLabelId} className="mb-2 block text-sm font-semibold text-gray-900">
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
                  "flex h-11 w-11 items-center justify-center rounded-full",
                  "border-2 border-gray-300 text-gray-700",
                  "transition-colors hover:bg-gray-100",
                  "disabled:border-gray-200 disabled:text-gray-300"
                )}
                aria-label="数量を減らす"
              >
                <Minus className="h-4 w-4" strokeWidth={2.5} />
              </button>
              <span className="min-w-[48px] text-center text-2xl font-bold text-gray-900" aria-live="polite">
                {quantity}
              </span>
              <button
                type="button"
                onClick={() => handleQuantityChange(1)}
                className={cn(
                  "flex h-11 w-11 items-center justify-center rounded-full",
                  "border-2 border-gray-300 text-gray-700",
                  "transition-colors hover:bg-gray-100"
                )}
                aria-label="数量を増やす"
              >
                <Plus className="h-4 w-4" strokeWidth={2.5} />
              </button>
            </div>
          </div>

          {/* タグ選択 */}
          <div>
            <span id={tagsLabelId} className="mb-2 block text-sm font-semibold text-gray-900">
              タグ
            </span>
            <div
              role="group"
              aria-labelledby={tagsLabelId}
              className="flex flex-wrap gap-2"
            >
              {tags.map((tag) => {
                const isSelected = selectedTagIds.includes(tag.id)
                return (
                  <button
                    key={tag.id}
                    type="button"
                    onClick={() => handleTagToggle(tag.id)}
                    aria-pressed={isSelected}
                    className={cn(
                      "inline-flex items-center gap-1 min-h-11 min-w-11 rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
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
                    "flex min-h-11 min-w-11 items-center gap-1 rounded-full px-3 py-1.5 text-sm font-medium",
                    "border-2 border-dashed border-gray-300 text-gray-500",
                    "transition-colors hover:border-gray-400 hover:text-gray-700",
                    "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
                  )}
                >
                  <Plus className="h-3 w-3" strokeWidth={2.5} />
                  追加
                </button>
              )}
            </div>

            {isAddingTag && (
              <div className="mt-2 flex items-center gap-2">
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
                    "rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white",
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
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}
            <FieldError id={tagRule.errorId} message={tagRule.error} />

            {selectedTagIds.length > 0 && (
              <div className="mt-2 flex items-center gap-2">
                <span className="text-xs text-gray-600">選択中:</span>
                <div className="flex flex-wrap gap-1">
                  {selectedTagIds.map((tagId) => {
                    const tag = tags.find((t) => t.id === tagId)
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

          {/* 新規アイテム追加ボタン */}
          <Button
            type="button"
            variant="secondary"
            className="w-full"
            onClick={handleAddNewItem}
            disabled={!name.trim()}
          >
            <Plus className="mr-2 h-4 w-4" />
            リストに追加
          </Button>
        </div>
      )}

      {/* 新しく追加する商品 */}
      {newItems.length > 0 && (
        <div className="rounded-lg border-2 border-green-200 bg-green-50 p-3">
          <p className="mb-2 text-sm font-semibold text-green-800">
            新しく追加する商品 ({newItems.length}件)
          </p>
          <ul className="space-y-2">
            {newItems.map((item) => (
              <li
                key={item.key}
                className="flex items-center justify-between rounded-lg bg-white p-2"
              >
                <span className="text-sm text-gray-900">
                  {withQuantity(item.name, item.quantity)}
                </span>
                <button
                  type="button"
                  onClick={() => handleRemoveNewItem(item.key)}
                  disabled={isSubmitting}
                  className="-my-2 -mr-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-gray-400 hover:bg-gray-100 hover:text-gray-600 disabled:opacity-40"
                  aria-label={`「${item.name}」を外す`}
                >
                  <X className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 送信ボタン（一覧が長くても押せるよう、スクロールの下端に留める。#260） */}
      <div
        className={cn(
          "sticky bottom-0 z-10 -mx-1 flex gap-2 bg-white px-1 pt-2",
          "pb-[max(0.5rem,env(safe-area-inset-bottom))]"
        )}
      >
        {showCancel && (
          <Button
            variant="ghost"
            className="flex-1"
            onClick={onCancel}
          >
            キャンセル
          </Button>
        )}
        <Button
          className={showCancel ? "flex-1" : "w-full"}
          onClick={handleSubmit}
          disabled={(totalCount === 0 && !canSubmitEmpty) || isSubmitting}
          data-testid="item-selector-submit"
        >
          {isSubmitting
            ? submittingLabel
            : totalCount > 0
              ? `${totalCount}件を${submitLabel}`
              : (emptySubmitLabel ?? "商品を選ぶか名前を入力")}
        </Button>
      </div>
    </div>
  )
}
