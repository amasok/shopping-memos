"use client"

import { useId, type ReactNode } from "react"
import { Check, Minus, Plus, X } from "lucide-react"
import { Badge, FieldError } from "@/components/ui"
import type { Tag } from "@/lib/db"
import { cn } from "@/lib/utils"
import { TEXT_LIMITS } from "@/shared/schemas/limits"
import type { ItemFieldsState } from "./useItemFields"

/**
 * 商品の入力欄。ItemForm（lg）と ItemSelector の新規入力（md）で使う
 *
 * - 入力の id は、2 つの画面が同時に出ても重ならないよう useId で作る（#264）
 * - 数量・タグは入力が 1 つではないので、見出しを span にして group から指す（#284）
 */
type FieldSize = "md" | "lg"

const styles = {
  md: {
    label: "text-sm",
    step: "h-11 w-11",
    stepIcon: "h-4 w-4",
    quantity: "min-w-[48px] text-2xl",
    chip: "min-h-11 min-w-11 px-3 py-1.5",
    chipPlus: "h-3 w-3",
    tagRow: "mt-2",
    tagAdd: "px-3",
    tagCancelIcon: "h-4 w-4",
    picked: "text-xs",
  },
  lg: {
    label: "text-base",
    step: "h-12 w-12",
    stepIcon: "h-5 w-5",
    quantity: "min-w-[56px] text-3xl",
    chip: "px-4 py-2",
    chipPlus: "h-4 w-4",
    tagRow: "mt-3",
    tagAdd: "px-4",
    tagCancelIcon: "h-5 w-5",
    picked: "text-sm",
  },
} as const

const labelClass = (size: FieldSize) => cn("mb-2 block font-semibold text-gray-900", styles[size].label)

const inputClass = cn(
  "w-full rounded-lg border-2 border-gray-300 px-4 py-3",
  "placeholder:font-normal placeholder:text-gray-400",
  "focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20",
  "aria-invalid:border-red-500"
)

interface FieldProps {
  fields: ItemFieldsState
  size: FieldSize
}

export function ItemNameField({ fields, size, testId }: FieldProps & { testId?: string }) {
  const id = useId()
  const { name, setName, nameRule } = fields
  return (
    <div>
      <label htmlFor={id} className={labelClass(size)}>
        商品名
      </label>
      <input
        id={id}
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
        data-testid={testId}
        {...nameRule.inputProps}
        className={cn(inputClass, "text-lg font-semibold text-gray-900")}
      />
      <FieldError id={nameRule.errorId} message={nameRule.error} />
    </div>
  )
}

/** children は欄の下に出すもの（URL のプレビューなど） */
export function ItemMemoField({ fields, size, testId, children }: FieldProps & { testId?: string; children?: ReactNode }) {
  const id = useId()
  const { memo, setMemo, memoRule } = fields
  return (
    <div>
      <label htmlFor={id} className={labelClass(size)}>
        メモ（任意）
      </label>
      <textarea
        id={id}
        maxLength={TEXT_LIMITS.memo}
        value={memo}
        onChange={(e) => {
          setMemo(e.target.value)
          memoRule.clear()
        }}
        placeholder="例: 低脂肪タイプ"
        rows={2}
        data-testid={testId}
        {...memoRule.inputProps}
        className={cn(inputClass, "resize-none text-base font-medium text-gray-900")}
      />
      <FieldError id={memoRule.errorId} message={memoRule.error} />
      {children}
    </div>
  )
}

/** testIdPrefix を渡すと、-decrease・-display・-increase を付けた data-testid を出す */
export function ItemQuantityField({ fields, size, testIdPrefix }: FieldProps & { testIdPrefix?: string }) {
  const labelId = useId()
  const { quantity, setQuantity } = fields
  const style = styles[size]
  const testId = (name: string) => testIdPrefix && `${testIdPrefix}-${name}`
  const changeBy = (delta: number) =>
    setQuantity((prev) => Math.min(TEXT_LIMITS.quantityMax, Math.max(1, prev + delta)))
  const stepClass = cn(
    "flex items-center justify-center rounded-full border-2 border-gray-300 text-gray-700",
    "transition-colors hover:bg-gray-100",
    style.step
  )
  return (
    <div>
      <span id={labelId} className={labelClass(size)}>
        数量
      </span>
      <div role="group" aria-labelledby={labelId} className="flex items-center gap-4">
        <button
          type="button"
          onClick={() => changeBy(-1)}
          disabled={quantity <= 1}
          className={cn(stepClass, "disabled:border-gray-200 disabled:text-gray-300")}
          aria-label="数量を減らす"
          data-testid={testId("decrease")}
        >
          <Minus className={style.stepIcon} strokeWidth={2.5} />
        </button>
        <span
          className={cn("text-center font-bold text-gray-900", style.quantity)}
          aria-live="polite"
          data-testid={testId("display")}
        >
          {quantity}
        </span>
        <button
          type="button"
          onClick={() => changeBy(1)}
          className={stepClass}
          aria-label="数量を増やす"
          data-testid={testId("increase")}
        >
          <Plus className={style.stepIcon} strokeWidth={2.5} />
        </button>
      </div>
    </div>
  )
}

export function ItemTagField({ fields, size, tags }: FieldProps & { tags: Tag[] | undefined }) {
  const labelId = useId()
  const { tagIds, setTagIds, tagInput } = fields
  const style = styles[size]
  const toggle = (id: string) =>
    setTagIds((prev) => (prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]))
  return (
    <div>
      <span id={labelId} className={labelClass(size)}>
        タグ
      </span>
      <div role="group" aria-labelledby={labelId} className="flex flex-wrap gap-2">
        {tags?.map((tag) => {
          const isSelected = tagIds.includes(tag.id)
          return (
            <button
              key={tag.id}
              type="button"
              onClick={() => toggle(tag.id)}
              aria-pressed={isSelected}
              className={cn(
                "inline-flex items-center gap-1 rounded-full text-sm font-medium transition-colors",
                "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2",
                style.chip,
                isSelected ? "bg-blue-600 text-white" : "bg-gray-100 text-gray-700 hover:bg-gray-200"
              )}
            >
              {/* 色だけに頼らず、選んでいる印を出す（#284） */}
              {isSelected && <Check className="h-3.5 w-3.5" strokeWidth={3} aria-hidden="true" />}
              {tag.name}
            </button>
          )
        })}
        {!tagInput.isOpen && (
          <button
            type="button"
            onClick={tagInput.open}
            className={cn(
              "flex items-center gap-1 rounded-full text-sm font-medium",
              "border-2 border-dashed border-gray-300 text-gray-500",
              "transition-colors hover:border-gray-400 hover:text-gray-700",
              "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2",
              style.chip
            )}
          >
            <Plus className={style.chipPlus} strokeWidth={2.5} />
            追加
          </button>
        )}
      </div>

      {tagInput.isOpen && (
        <div className={cn("flex items-center gap-2", style.tagRow)}>
          <input
            type="text"
            placeholder="新しいタグ名"
            autoFocus
            {...tagInput.inputProps}
            onKeyDown={tagInput.onKeyDown}
            className={cn(
              "flex-1 rounded-lg border-2 border-gray-300 px-3 py-2 text-sm",
              "font-medium text-gray-900",
              "focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20",
              "aria-invalid:border-red-500"
            )}
          />
          <button
            type="button"
            onClick={tagInput.add}
            disabled={!tagInput.canAdd}
            className={cn(
              "rounded-lg bg-blue-600 py-2 text-sm font-medium text-white",
              "transition-colors hover:bg-blue-700",
              "disabled:bg-gray-300 disabled:text-gray-500",
              style.tagAdd
            )}
          >
            追加
          </button>
          <button
            type="button"
            onClick={tagInput.close}
            className="flex h-9 w-9 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100"
            aria-label="キャンセル"
          >
            <X className={style.tagCancelIcon} />
          </button>
        </div>
      )}
      <FieldError id={tagInput.errorId} message={tagInput.error} />

      {tagIds.length > 0 && (
        <div className={cn("flex items-center gap-2", style.tagRow)}>
          <span className={cn("text-gray-600", style.picked)}>選択中:</span>
          <div className="flex flex-wrap gap-1">
            {tagIds.map((tagId) => {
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
  )
}
