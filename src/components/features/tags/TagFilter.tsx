"use client"

import { cn } from "@/lib/utils"
import { Check } from "lucide-react"
import { useId } from "react"

interface Tag {
  id: string
  name: string
}

interface TagFilterProps {
  tags: Tag[] | undefined
  selectedTagId: string | null
  onTagSelect: (tagId: string | null) => void
  tagItemCounts?: Map<string, number>
  label?: string
  size?: "sm" | "md"
  showItemCount?: boolean
}

const sizeClasses = {
  sm: "px-3 py-1.5 text-sm",
  md: "px-4 py-2 text-sm",
}

export function TagFilter({
  tags,
  selectedTagId,
  onTagSelect,
  tagItemCounts,
  label,
  size = "sm",
  showItemCount = true,
}: TagFilterProps) {
  const labelId = useId()

  if (!tags || tags.length === 0) {
    return null
  }

  return (
    <div>
      {label && (
        <span id={labelId} className="mb-2 block text-base font-semibold text-gray-900">
          {label}
        </span>
      )}
      <div
        role="group"
        aria-labelledby={label ? labelId : undefined}
        className="flex flex-wrap gap-2"
        data-testid="tag-filter"
      >
        <button
          type="button"
          onClick={() => onTagSelect(null)}
          aria-pressed={selectedTagId === null}
          className={cn(
            "inline-flex items-center gap-1 rounded-full font-semibold transition-colors",
            "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2",
            sizeClasses[size],
            selectedTagId === null
              ? "bg-gray-900 text-white"
              : "bg-gray-100 text-gray-700 hover:bg-gray-200"
          )}
          data-testid="tag-filter-all"
        >
          {selectedTagId === null && <SelectedMark />}
          すべて
        </button>
        {tags.map((tag) => {
          const itemCount = tagItemCounts?.get(tag.id) ?? 0
          const isSelected = selectedTagId === tag.id
          return (
            <button
              key={tag.id}
              type="button"
              onClick={() => onTagSelect(tag.id === selectedTagId ? null : tag.id)}
              data-testid={`tag-filter-${tag.id}`}
              aria-pressed={isSelected}
              className={cn(
                "inline-flex items-center gap-1 rounded-full font-semibold transition-colors",
                "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2",
                sizeClasses[size],
                isSelected
                  ? "bg-blue-600 text-white"
                  : "bg-gray-100 text-gray-700 hover:bg-gray-200"
              )}
            >
              {isSelected && <SelectedMark />}
              {tag.name}
              {showItemCount && (
                <span className="ml-1 opacity-70">({itemCount})</span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}


// 選択状態を色だけに頼らず伝える印。名前は aria-pressed で伝わるので読み上げない（#284）
function SelectedMark() {
  return <Check className="h-3.5 w-3.5" strokeWidth={3} aria-hidden="true" />
}
