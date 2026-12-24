"use client"

import { useState } from "react"
import { BottomSheet, Button, FieldError } from "@/components/ui"
import { useTagInput } from "@/hooks/useTagInput"
import { cn } from "@/lib/utils"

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
  const [selected, setSelected] = useState<string[]>([])
  // 作ったタグが一覧に届く前でも出す
  const [created, setCreated] = useState<ScopeTag[]>([])

  const scopeTags = tags.filter((tag) => tag.groupId === groupId)
  const shown = [...scopeTags, ...created.filter((c) => !scopeTags.some((t) => t.id === c.id))]

  const toggle = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]))
  }

  const newTag = useTagInput(groupId, shown, {
    onPick: ({ id, name }) => {
      setCreated((prev) => (shown.some((tag) => tag.id === id) ? prev : [...prev, { id, name, groupId }]))
      setSelected((prev) => (prev.includes(id) ? prev : [...prev, id]))
    },
    // 文は catalog「選んだ商品の削除とタグの一括付けの一部の失敗」で決めている
    failurePhrase: "タグを作れませんでした",
  })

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
          void newTag.add()
        }}
      >
        <input
          type="text"
          placeholder="新しいタグ"
          data-testid="bulk-tag-new-input"
          {...newTag.inputProps}
          className="min-w-0 flex-1 rounded-lg border-2 border-gray-200 px-3 py-2 text-base focus:border-blue-500 focus:outline-none aria-invalid:border-red-500"
        />
        <Button type="submit" variant="secondary" disabled={disabled || newTag.isCreating || !newTag.canAdd} data-testid="bulk-tag-new-add">
          追加
        </Button>
        <FieldError id={newTag.errorId} message={newTag.error} className="mt-0 w-full" />
      </form>

      <Button
        type="button"
        className="w-full"
        onClick={() => onApply(selected)}
        disabled={disabled || newTag.isCreating || selected.length === 0}
        data-testid="bulk-tag-apply"
      >
        つける
      </Button>
    </div>
  )
}
