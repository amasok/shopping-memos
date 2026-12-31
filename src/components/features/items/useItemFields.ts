"use client"

import { useState } from "react"
import type { Tag } from "@/lib/db"
import { useFieldRule } from "@/hooks/useFieldRule"
import { useTagInput } from "@/hooks/useTagInput"

/**
 * 商品の入力（名前・メモ・数量・タグ）の状態と検証。ItemForm と ItemSelector で使う。
 * 欄は ItemFields の部品で出す
 */
export function useItemFields(groupId: string | undefined, tags: Tag[] | undefined) {
  const [name, setName] = useState("")
  const [quantity, setQuantity] = useState(1)
  const [memo, setMemo] = useState("")
  const [tagIds, setTagIds] = useState<string[]>([])
  // 書けない名前・メモの理由（#299）
  const nameRule = useFieldRule("itemName")
  const memoRule = useFieldRule("memo")
  const tagInput = useTagInput(groupId, tags, {
    // 追加したタグは選んだ状態にする
    onPick: ({ id }) => setTagIds((prev) => (prev.includes(id) ? prev : [...prev, id])),
  })

  return {
    name,
    setName,
    quantity,
    setQuantity,
    memo,
    setMemo,
    tagIds,
    setTagIds,
    nameRule,
    memoRule,
    tagInput,
    /** 名前が入っているか */
    hasName: name.trim() !== "",
    /** 何か入れたか（新しいタグの入力を開いただけでも true） */
    isTouched: name !== "" || memo !== "" || quantity !== 1 || tagIds.length > 0 || tagInput.isOpen,
    /** 送る前に確かめる。書けない名前・メモなら欄に理由を出して false を返す（両方の理由を一度に出す。#299） */
    check: () => {
      const nameOk = nameRule.check(name.trim())
      const memoOk = memoRule.check(memo.trim())
      return nameOk && memoOk
    },
    /** 送る値（前後の空白を除く） */
    values: { name: name.trim(), quantity, memo: memo.trim() || undefined, tagIds },
    /** 入力を values に入れ替える。渡さなければ空に戻す */
    reset: (values?: { name: string; quantity: number; memo?: string; tagIds: string[] }) => {
      setName(values?.name ?? "")
      setQuantity(values?.quantity ?? 1)
      setMemo(values?.memo ?? "")
      setTagIds(values?.tagIds ?? [])
      nameRule.clear()
      memoRule.clear()
    },
  }
}

export type ItemFieldsState = ReturnType<typeof useItemFields>
