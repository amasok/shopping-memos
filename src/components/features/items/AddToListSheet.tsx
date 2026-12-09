"use client"

import { BottomSheet } from "@/components/ui"
import { cn } from "@/lib/utils"

export interface AddToListTarget {
  id: string
  name: string
  /** リストの商品の件数 */
  itemCount: number
}

interface AddToListSheetProps {
  isOpen: boolean
  onClose: () => void
  /** 表示中のスコープの進行中のリスト（画面の下のリストと同じ順） */
  lists: AddToListTarget[]
  disabled: boolean
  onSelect: (listId: string) => void
}

/** 追加先のリストのシート（#293。shopping「選んだ商品を進行中のリストに追加する」） */
export function AddToListSheet({ isOpen, onClose, lists, disabled, onSelect }: AddToListSheetProps) {
  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title="追加先のリスト">
      <ul className="space-y-2" data-testid="add-to-list-targets">
        {lists.map((list) => (
          <li key={list.id}>
            <button
              type="button"
              onClick={() => onSelect(list.id)}
              disabled={disabled}
              data-testid={`add-to-list-target-${list.id}`}
              className={cn(
                "flex w-full items-center justify-between gap-3 rounded-lg border border-gray-200 px-4 py-3 text-left",
                "hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
              )}
            >
              <span className="min-w-0 truncate text-base font-medium text-gray-900">{list.name}</span>
              <span className="shrink-0 text-sm text-gray-500">{list.itemCount} 件</span>
            </button>
          </li>
        ))}
      </ul>
    </BottomSheet>
  )
}
