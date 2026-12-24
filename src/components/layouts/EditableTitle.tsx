"use client"

import { Pencil } from "lucide-react"
import { useState } from "react"
import { Button, FieldError } from "@/components/ui"
import { useExclusive } from "@/hooks/useExclusive"
import { useFieldRule } from "@/hooks/useFieldRule"
import { cn } from "@/lib/utils"
import type { FieldKind } from "@/modules/e2ee/domain/fieldRules"
import { TEXT_LIMITS } from "@/shared/schemas/limits"

interface EditableTitleOptions {
  kind: Extract<FieldKind, "listName" | "groupName">
  /** 今の名前 */
  value: string
  /** 前後の空白を除いた名前を保存する。できたら true、できなければ（知らせてから）false を返し、編集を続けさせる */
  onSave: (name: string) => Promise<boolean>
  /** 編集を始めることも、保存することもできない（オフラインなど） */
  isDisabled?: boolean
}

/** ヘッダーの名前の編集（#388）。編集中は、今の名前が変わっても入力を上書きしない */
export function useEditableTitle({ kind, value, onSave, isDisabled = false }: EditableTitleOptions) {
  const rule = useFieldRule(kind)
  const { run } = useExclusive()
  // 編集中の入力。null なら編集していない
  const [draft, setDraft] = useState<string | null>(null)

  const edit = (next: string | null) => {
    setDraft(next)
    rule.clear()
  }

  const save = () =>
    run(async () => {
      // 入力の Enter からも呼ばれるので、押せないときはここでも止める（#62 O9 の D6）
      const name = draft?.trim()
      if (!name || isDisabled || !rule.check(name)) return
      if (!(await onSave(name))) return
      // 保存の間に書き足した分は消さない
      setDraft((current) => (current === draft ? null : current))
    })

  return { kind, value, isDisabled, rule, draft, edit, save }
}

type EditableTitleState = ReturnType<typeof useEditableTitle>

interface EditableTitleProps {
  title: EditableTitleState
  /** 名前がないときに出す文 */
  fallback?: string
  /** false なら名前を出すだけ */
  canEdit?: boolean
  /** 押せない理由の文の id */
  disabledHintId?: string
  /** ボタンの data-testid。入力欄は `-input`、保存は `-save` を付ける */
  testId: string
}

/** ヘッダーの真ん中に置く名前。押すと入力欄に変わる。書けない理由は、バーの下に EditableTitleError で出す */
export function EditableTitle({ title, fallback, canEdit = true, disabledHintId, testId }: EditableTitleProps) {
  const { kind, value, isDisabled, rule, draft, edit, save } = title

  if (draft === null) {
    return (
      <button
        type="button"
        onClick={() => edit(value)}
        className={cn(
          "flex min-w-0 items-center gap-1 rounded-lg px-1 text-lg font-semibold text-white",
          canEdit && "active:bg-white/20"
        )}
        disabled={!canEdit || isDisabled}
        aria-describedby={canEdit ? disabledHintId : undefined}
        data-testid={testId}
      >
        <span className="truncate">{value || fallback}</span>
        {canEdit && <Pencil className="h-4 w-4 shrink-0 text-white/80" />}
      </button>
    )
  }

  return (
    <div className="flex flex-1 items-center gap-2 px-2">
      <input
        type="text"
        value={draft}
        maxLength={TEXT_LIMITS[kind]}
        onChange={(e) => edit(e.target.value)}
        autoFocus
        data-testid={`${testId}-input`}
        {...rule.inputProps}
        className={cn(
          "min-w-0 flex-1 rounded-lg border-2 border-blue-500 bg-white px-3 py-1.5",
          "text-base font-semibold text-gray-900",
          "focus:outline-none aria-invalid:border-red-500"
        )}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault()
            void save()
          }
          if (e.key === "Escape") edit(null)
        }}
      />
      <Button
        size="sm"
        onClick={() => void save()}
        disabled={isDisabled}
        aria-describedby={disabledHintId}
        data-testid={`${testId}-save`}
      >
        保存
      </Button>
    </div>
  )
}

/** 書けない名前の理由 */
export function EditableTitleError({ title }: { title: EditableTitleState }) {
  return (
    <FieldError
      id={title.rule.errorId}
      message={title.rule.error}
      className="mt-0 bg-red-50 px-4 py-2 text-center text-red-700"
    />
  )
}
