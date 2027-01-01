import type { ReactNode } from "react"
import { LoadingSpinner } from "@/components/ui"
import type { AddTargets } from "@/hooks/data"
import { cn } from "@/lib/utils"
import { NEW_LIST } from "./useTargetChoice"

interface TargetPickerProps {
  targets: Pick<AddTargets, "lists" | "isLoading" | "isWaitingForGroupKey">
  value: string | null
  onChange: (value: string) => void
  /** 「新しいリスト」を選んだときに出す、リスト名の欄 */
  newListField: ReactNode
}

/** まとめて追加の追加先（進行中のリストと「新しいリスト」） */
export function TargetPicker({ targets, value, onChange, newListField }: TargetPickerProps) {
  const options = [...targets.lists.map(({ id, name }) => ({ id, name })), { id: NEW_LIST, name: "新しいリスト" }]
  return (
    <fieldset className="min-w-0" data-testid="paste-targets">
      <legend className="mb-2 text-base font-semibold text-gray-900">追加先</legend>
      {targets.isLoading ? (
        <div role="status" className="flex items-center gap-3 rounded-xl bg-white p-4 text-gray-600 shadow-sm">
          <LoadingSpinner size="sm" />
          追加先を読み込み中...
        </div>
      ) : targets.isWaitingForGroupKey ? (
        <p role="status" className="rounded-xl bg-white p-4 text-gray-600 shadow-sm">
          このグループの鍵がまだ届いていないので、追加できません
        </p>
      ) : (
        <div className="divide-y divide-gray-100 rounded-xl bg-white px-4 shadow-sm">
          {options.map((option) => (
            <label key={option.id} className="flex min-h-12 cursor-pointer items-center gap-3 py-2">
              <input
                type="radio"
                name="paste-target"
                value={option.id}
                checked={value === option.id}
                onChange={() => onChange(option.id)}
                className="h-5 w-5 shrink-0 accent-[var(--theme-primary)]"
                data-testid={`paste-target-${option.id}`}
              />
              <span
                className={cn(
                  "min-w-0 font-medium text-gray-900 [overflow-wrap:anywhere]",
                  value === option.id && "font-semibold"
                )}
              >
                {option.name}
              </span>
            </label>
          ))}
        </div>
      )}
      {!targets.isLoading && !targets.isWaitingForGroupKey && value === NEW_LIST && (
        <div className="mt-3">{newListField}</div>
      )}
    </fieldset>
  )
}
