"use client"

import { useEffect, useState } from "react"
import { useSync } from "@/contexts/SyncContext"
import { openGroupNames } from "@/infrastructure/local/rowCipher"
import { E1_PREFIX } from "@/shared/schemas/e2ee"

/**
 * グループの名前を読める形にする（#300）。鍵を持たない・閉じている間は「（読めない値）」。
 * 暗号化したグループがなければ、渡した配列をそのまま返す。解き終えるまでは undefined（読み込み中）
 */
export function useOpenedGroups<T extends { id: string; name: string }>(rows: T[] | undefined): T[] | undefined {
  const { groupKeys } = useSync()
  const [opened, setOpened] = useState<{ from: T[]; rows: T[] } | null>(null)
  const needsOpening = rows?.some(({ id, name }) => name.startsWith(E1_PREFIX) || groupKeys?.isEncrypted(id)) ?? false

  useEffect(() => {
    if (!rows || !needsOpening) return
    let isStale = false
    openGroupNames(groupKeys, rows).then(
      (next) => {
        if (!isStale) setOpened({ from: rows, rows: next })
      },
      (error) => console.error("Failed to open group names:", error)
    )
    return () => {
      isStale = true
    }
  }, [rows, needsOpening, groupKeys])

  if (!rows || !needsOpening) return rows
  if (opened?.from === rows) return opened.rows
  // 一覧を取り直したとき、解き終えるまでは前に解いた名前を出す（開いている画面を読み込み中に戻さないため）
  const names = new Map(opened?.rows.map(({ id, name }) => [id, name]))
  if (!rows.every(({ id }) => names.has(id))) return undefined
  return rows.map((row) => ({ ...row, name: names.get(row.id) ?? row.name }))
}
