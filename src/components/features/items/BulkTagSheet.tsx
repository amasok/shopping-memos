"use client"

import { useState } from "react"
import { BottomSheet, Button, FieldError } from "@/components/ui"
import { useToast } from "@/contexts/ToastContext"
import { useTagMutations } from "@/hooks/data"
import { useFieldRule } from "@/hooks/useFieldRule"
import { cn } from "@/lib/utils"
import { TEXT_LIMITS } from "@/shared/schemas/limits"

interface ScopeTag {
  id: string
  name: string
  groupId?: string
}

interface BulkTagSheetProps {
  isOpen: boolean
  onClose: () => void
  /** 今のスコープ（個人か表示中のグループ）のタグ */
  tags: ScopeTag[]
  /** 今のスコープ（個人なら undefined）。新しいタグはここに作る */
  groupId: string | undefined
  /** 処理中はボタンを押せなくする */
  disabled: boolean
  onApply: (tagIds: string[]) => void
}

/** タグの一括付けのシート（#256。catalog「選んだ商品へのタグの一括付け」） */
export function BulkTagSheet({ isOpen, onClose, ...props }: BulkTagSheetProps) {
  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title="タグをつける">
      {/* 開くたびに選択と入力を空にする */}
      {isOpen && <BulkTagForm {...props} />}
    </BottomSheet>
  )
}

function BulkTagForm({ tags, groupId, disabled, onApply }: Omit<BulkTagSheetProps, "isOpen" | "onClose">) {
  const { createTag } = useTagMutations()
  const { showError } = useToast()
  const [selected, setSelected] = useState<string[]>([])
  // 作ったタグが一覧に届く前でも出す
  const [created, setCreated] = useState<ScopeTag[]>([])
  const [newName, setNewName] = useState("")
  const [isCreating, setIsCreating] = useState(false)
  const tagRule = useFieldRule("tagName")

  const scopeTags = tags.filter((tag) => tag.groupId === groupId)
  const shown = [...scopeTags, ...created.filter((c) => !scopeTags.some((t) => t.id === c.id))]

  const toggle = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]))
  }
  const choose = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev : [...prev, id]))
  }

  const handleAdd = async () => {
    const name = newName.trim()
    if (!name || isCreating) return
    // 同じ名前のタグがあれば作らずにそれを選ぶ
    const existing = shown.find((tag) => tag.name === name)
    if (existing) {
      choose(existing.id)
      setNewName("")
      return
    }
    if (!tagRule.check(name)) return
    setIsCreating(true)
    try {
      const tag = await createTag({ name, groupId })
      setCreated((prev) => [...prev, { id: tag.id, name, groupId }])
      choose(tag.id)
      setNewName("")
    } catch (error) {
      // シートは開いたまま、入力も残す
      console.error("Failed to create tag:", error)
      showError("タグを作れませんでした")
    } finally {
      setIsCreating(false)
    }
  }

  return (
    <div className="space-y-4" data-testid="bulk-tag-sheet">
      {shown.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {shown.map((tag) => {
            const isOn = selected.includes(tag.id)
            return (
              <button
                key={tag.id}
                type="button"
                onClick={() => toggle(tag.id)}
                disabled={disabled}
                aria-pressed={isOn}
                data-testid={`bulk-tag-option-${tag.id}`}
                className={cn(
                  "rounded-full border px-3 py-1.5 text-sm font-medium",
                  isOn ? "border-blue-600 bg-blue-600 text-white" : "border-gray-300 bg-white text-gray-700"
                )}
              >
                {tag.name}
              </button>
            )
          })}
        </div>
      )}

      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void handleAdd()
        }}
      >
        <input
          type="text"
          value={newName}
          onChange={(e) => {
            setNewName(e.target.value)
            tagRule.clear()
          }}
          placeholder="新しいタグ"
          maxLength={TEXT_LIMITS.tagName}
          data-testid="bulk-tag-new-input"
          {...tagRule.inputProps}
          className="min-w-0 flex-1 rounded-lg border-2 border-gray-200 px-3 py-2 text-base focus:border-blue-500 focus:outline-none aria-invalid:border-red-500"
        />
        <Button type="submit" variant="secondary" disabled={disabled || isCreating || !newName.trim()} data-testid="bulk-tag-new-add">
          追加
        </Button>
        <FieldError id={tagRule.errorId} message={tagRule.error} className="mt-0 w-full" />
      </form>

      <Button
        type="button"
        className="w-full"
        onClick={() => onApply(selected)}
        disabled={disabled || isCreating || selected.length === 0}
        data-testid="bulk-tag-apply"
      >
        つける
      </Button>
    </div>
  )
}
