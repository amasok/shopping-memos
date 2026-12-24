"use client"

import { Button, Checkbox } from "@/components/ui"
import type { ShoppingItem, Tag } from "@/lib/db"
import { cn } from "@/lib/utils"
import { useToast } from "@/contexts/ToastContext"
import { ItemMemoField, ItemNameField, ItemQuantityField, ItemTagField } from "./ItemFields"
import { PartialSubmitError } from "./partialSubmit"
import { useItemFields } from "./useItemFields"
import { Package, Plus, X } from "lucide-react"
import { useRef, useState } from "react"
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
  const fields = useItemFields(groupId, tags)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const { showError } = useToast()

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
      if (!modeChosen && mode === "new" && fields.name === "" && fields.memo === "" && newItems.length === 0) {
        setMode("select")
      }
    } else {
      const kept = pickExisting(selectedIds, existingItems)
      if (kept.length !== selectedIds.length) setSelectedIds(kept)
    }
  }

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

  // 名前が入っていれば、新規入力のフォームの内容を新しい商品にして新規追加アイテムに移す（フォームは空にする）。
  // 書けない名前・メモなら移さずに欄に理由を出し、"invalid" を返す（#299）
  const commitPendingNewItem = (): KeyedNewItem | "invalid" | undefined => {
    if (!fields.hasName) return undefined
    if (!fields.check()) {
      // 理由が見えるように、入力の欄のあるタブに移る
      chooseMode("new")
      return "invalid"
    }

    const item: KeyedNewItem = { key: nextNewItemKey.current++, ...fields.values }
    setNewItems((prev) => [...prev, item])
    fields.reset()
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

  const totalCount = selectedIds.length + newItems.length + (fields.hasName ? 1 : 0)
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
      // シートを閉じる途中 (300ms) に開き直されても次を選べるよう、空に戻しておく。
      // 0 件では押せないので、閉じる途中の二重の送信にもならない。
      // 0 件でも送れる画面 (リストの作成) では、画面を移るまで押せないままにする (#388)
      if (!canSubmitEmpty) {
        setSelectedIds([])
        setNewItems([])
        fields.reset()
        fields.tagInput.close()
        setIsSubmitting(false)
      }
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
          <ItemNameField fields={fields} size="md" />
          <ItemMemoField fields={fields} size="md" />
          <ItemQuantityField fields={fields} size="md" />
          <ItemTagField fields={fields} size="md" tags={tags} />

          {/* 新規アイテム追加ボタン */}
          <Button
            type="button"
            variant="secondary"
            className="w-full"
            onClick={handleAddNewItem}
            disabled={!fields.hasName}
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
