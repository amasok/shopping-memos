"use client"

import { cn } from "@/lib/utils"
import { ClipboardList, FolderInput, ListPlus, Tag as TagIcon, Trash2, X } from "lucide-react"
import type { ReactNode } from "react"

interface SelectionActionBarProps {
  count: number
  /** 「グループを移動」を出すか（サーバーファーストで移動先があるときだけ） */
  canMove: boolean
  /** 「リストに追加」を出すか（表示中のスコープに進行中のリストがあるときだけ。#293） */
  canAddToList: boolean
  /** 処理中はすべてのボタンを押せなくする */
  disabled: boolean
  onDelete: () => void
  onCreateList: () => void
  onAddToList: () => void
  onMove: () => void
  onTag: () => void
  onCancel: () => void
}

function ActionButton({
  onClick,
  disabled,
  icon,
  label,
  testId,
  danger,
}: {
  onClick: () => void
  disabled: boolean
  icon: ReactNode
  label: string
  testId: string
  danger?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      className={cn(
        "flex flex-1 flex-col items-center gap-1 rounded-lg px-2 py-2 text-xs font-medium",
        "hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50",
        danger ? "text-red-600" : "text-gray-700"
      )}
    >
      {icon}
      {label}
    </button>
  )
}

/** 選ぶモードの操作のバー（#256。catalog「商品を選ぶモード」） */
export function SelectionActionBar({
  count,
  canMove,
  canAddToList,
  disabled,
  onDelete,
  onCreateList,
  onAddToList,
  onMove,
  onTag,
  onCancel,
}: SelectionActionBarProps) {
  return (
    <div
      className="fixed inset-x-0 bottom-[var(--bottom-nav-h)] z-30 mx-auto max-w-lg border-t border-gray-200 bg-white px-3 pb-2 pt-2 shadow-lg"
      role="toolbar"
      aria-label="選んだ商品の操作"
      data-testid="selection-bar"
    >
      <div className="mb-1 flex items-center justify-between">
        <p className="text-sm font-semibold text-gray-900" data-testid="selection-count">
          {count} 件を選択中
        </p>
        <button
          type="button"
          onClick={onCancel}
          disabled={disabled}
          className="rounded-full p-2 text-gray-500 hover:bg-gray-100 disabled:opacity-50"
          aria-label="選ぶのをやめる"
          data-testid="selection-cancel"
        >
          <X className="h-5 w-5" />
        </button>
      </div>
      <div className="flex gap-1">
        <ActionButton
          onClick={onDelete}
          disabled={disabled}
          icon={<Trash2 className="h-5 w-5" />}
          label="削除"
          testId="bulk-delete"
          danger
        />
        <ActionButton
          onClick={onCreateList}
          disabled={disabled}
          icon={<ClipboardList className="h-5 w-5" />}
          label="リストを作る"
          testId="bulk-create-list"
        />
        {canAddToList && (
          <ActionButton
            onClick={onAddToList}
            disabled={disabled}
            icon={<ListPlus className="h-5 w-5" />}
            label="リストに追加"
            testId="bulk-add-to-list"
          />
        )}
        {canMove && (
          <ActionButton
            onClick={onMove}
            disabled={disabled}
            icon={<FolderInput className="h-5 w-5" />}
            label="グループを移動"
            testId="bulk-move"
          />
        )}
        <ActionButton
          onClick={onTag}
          disabled={disabled}
          icon={<TagIcon className="h-5 w-5" />}
          label="タグをつける"
          testId="bulk-tag"
        />
      </div>
    </div>
  )
}
