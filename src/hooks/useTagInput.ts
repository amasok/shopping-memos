"use client"

import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react"
import { useToast } from "@/contexts/ToastContext"
import { useTagMutations } from "@/hooks/data"
import { TEXT_LIMITS } from "@/shared/schemas/limits"
import { useExclusive } from "./useExclusive"
import { useFieldRule } from "./useFieldRule"

export interface UseTagInputOptions {
  /** 追加するタグが決まったとき（同じ名前のタグがあればそのタグ、なければ作ったタグ） */
  onPick?: (tag: { id: string; name: string }) => void
  /** 作れなかったときの知らせの句 */
  failurePhrase?: string
}

/**
 * 新しいタグの入力（照合・検証・作成・二重押しの守り）。タグを追加する画面はすべてこれを使う
 *
 * - 同じ名前のタグがあれば、作らずにそれを使う。同じグループ（または個人）のタグだけを見る。
 *   タグはグループごとのもので、グループの切り替えの直後は前のグループのタグが tags に残ることもある (#263)
 * - 書けない名前なら作らず、欄に理由を出す (#299)
 * - 作れなかったら入力欄を残し、押し直せるようにする (#259)
 * - 作り終わる前にもう一度押されても、同じ名前のタグを 2 つ作らない (#388)
 */
export function useTagInput(
  groupId: string | undefined,
  tags: ReadonlyArray<{ id: string; name: string; groupId?: string }> | undefined,
  { onPick, failurePhrase = "タグを追加できませんでした" }: UseTagInputOptions = {}
) {
  const { createTag } = useTagMutations()
  const { showError } = useToast()
  const { run, isRunning } = useExclusive()
  const rule = useFieldRule("tagName")
  // session は入力を閉じるたびに変わる番号。作成を待つ間に閉じて開き直した入力を、終わったときに閉じないために使う
  const [input, setInput] = useState({ isOpen: false, name: "", session: 0 })
  // タグを作り終えた入力の session。1 つの入力からは 1 つしか作らない
  const createdSession = useRef<number | null>(null)

  // タグの作成を待つ間にグループが変わったかを見るため、今のグループを控える (#263)
  const groupIdRef = useRef(groupId)
  useEffect(() => {
    groupIdRef.current = groupId
  }, [groupId])

  const open = () => setInput((cur) => ({ ...cur, isOpen: true }))

  /** 入力を空にして閉じる */
  const close = () => {
    setInput((cur) => ({ isOpen: false, name: "", session: cur.session + 1 }))
    rule.clear()
  }

  const add = async () => {
    const name = input.name.trim()
    if (!name) return

    const existing = tags?.find((tag) => tag.name === name && tag.groupId === groupId)
    if (existing) {
      onPick?.(existing)
      close()
      return
    }

    // 作り終わってから入力が閉じた画面に描き直されるまでの間に、もう一度押された (#388)
    if (createdSession.current === input.session) return
    if (!rule.check(name)) return
    try {
      const created = await run(() => createTag({ name, groupId }))
      if (created === null) return
      createdSession.current = input.session
      // 作っている間にグループが変わったら、前のグループのタグは選ばない (#263)
      if (groupIdRef.current === groupId) onPick?.({ id: created.id, name })
    } catch (error) {
      console.error("Failed to create tag:", error)
      showError(failurePhrase)
      return
    }
    setInput((cur) =>
      cur.session === input.session ? { isOpen: false, name: "", session: cur.session + 1 } : cur
    )
    rule.clear()
  }

  return {
    isOpen: input.isOpen,
    open,
    close,
    add,
    /** 名前が入っていて、追加を押せるか */
    canAdd: input.name.trim() !== "",
    /** 作っている途中か */
    isCreating: isRunning,
    /** 書けない理由。errorId と一緒に FieldError に渡す */
    error: rule.error,
    errorId: rule.errorId,
    /** 入力欄に付ける属性 */
    inputProps: {
      value: input.name,
      maxLength: TEXT_LIMITS.tagName,
      onChange: (e: ChangeEvent<HTMLInputElement>) => {
        const name = e.target.value
        setInput((cur) => ({ ...cur, name }))
        rule.clear()
      },
      ...rule.inputProps,
    },
    /** form で囲まない入力欄に付ける。Enter で追加し、Escape で閉じる */
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") {
        e.preventDefault()
        void add()
      }
      if (e.key === "Escape") close()
    },
  }
}

export type TagInput = ReturnType<typeof useTagInput>
