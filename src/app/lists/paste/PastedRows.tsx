import { useId } from "react"
import { Checkbox } from "@/components/ui"
import { cn } from "@/lib/utils"
import type { PastedRow } from "@/modules/shopping/domain/services/pastedItems"

interface PastedRowsProps {
  rows: readonly PastedRow[]
  selected: ReadonlySet<string>
  /** 追加先のリストにもうある商品の名前 */
  namesInTarget: ReadonlySet<string> | null
  onChange: (name: string, isSelected: boolean) => void
}

/** 並べた行。名前は信用できない文なので、文字としてだけ出す（リンク・タグ・URL のプレビューにしない） */
export function PastedRows({ rows, selected, namesInTarget, onChange }: PastedRowsProps) {
  const idPrefix = useId()
  return (
    <ul className="divide-y divide-gray-100 rounded-xl bg-white px-4 shadow-sm" data-testid="paste-rows">
      {rows.map(({ name, error }, index) => {
        const note = error ?? (namesInTarget?.has(name) ? "リストにあります" : null)
        const noteId = `${idPrefix}-${index}`
        return (
          <li key={name} className="py-1" data-testid="paste-row">
            <Checkbox
              label={name}
              checked={selected.has(name)}
              disabled={error !== null}
              onChange={(event) => onChange(name, event.target.checked)}
              aria-describedby={note ? noteId : undefined}
              className="w-full py-2"
            />
            {note && (
              <p id={noteId} className={cn("-mt-1 pb-2 pl-9 text-sm", error ? "text-red-700" : "text-gray-600")}>
                {note}
              </p>
            )}
          </li>
        )
      })}
    </ul>
  )
}
