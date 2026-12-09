"use client"

import { BottomSheet } from "@/components/ui"
import { cn } from "@/lib/utils"

export interface MoveTarget {
  /** 個人なら undefined */
  groupId: string | undefined
  name: string
}

/** 今のグループ以外の移動先（「個人」と入っているグループ） */
export function moveTargets(currentGroupId: string | undefined, groups: { id: string; name: string }[]): MoveTarget[] {
  const targets: MoveTarget[] = []
  if (currentGroupId !== undefined) targets.push({ groupId: undefined, name: "個人" })
  for (const group of groups) {
    if (group.id !== currentGroupId) targets.push({ groupId: group.id, name: group.name })
  }
  return targets
}

interface MoveGroupSheetProps {
  isOpen: boolean
  onClose: () => void
  targets: MoveTarget[]
  disabled: boolean
  onSelect: (groupId: string | undefined) => void
}

/** 移動先のグループのシート（#256。catalog「選んだ商品のグループの移動」） */
export function MoveGroupSheet({ isOpen, onClose, targets, disabled, onSelect }: MoveGroupSheetProps) {
  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title="移動先のグループ">
      <ul className="space-y-2" data-testid="move-targets">
        {targets.map((target) => (
          <li key={target.groupId ?? "personal"}>
            <button
              type="button"
              onClick={() => onSelect(target.groupId)}
              disabled={disabled}
              data-testid={`move-target-${target.groupId ?? "personal"}`}
              className={cn(
                "w-full rounded-lg border border-gray-200 px-4 py-3 text-left text-base font-medium text-gray-900",
                "hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
              )}
            >
              {target.name}
            </button>
          </li>
        ))}
      </ul>
    </BottomSheet>
  )
}
