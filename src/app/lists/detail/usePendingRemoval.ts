"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { TOAST_DURATION_MS, useToast } from "@/contexts/ToastContext"

/** 外す商品。name は知らせに出す */
export interface RemovalTarget {
  id: string
  name: string
}

interface UsePendingRemovalOptions<Actions> {
  /** リストから外す書き込み */
  removeItem: (id: string) => Promise<unknown>
  /**
   * 待っている「外す」を書いてからでないと実行してはいけない操作（画面の移動・完了・削除）。
   * runAfterRemovals の中だけで受け取れるようにして、書き忘れを防ぐ
   */
  actions: Actions
}

/**
 * リストの商品を「外す」（#257）: すぐ一覧から隠し、知らせが消えるまで（TOAST_DURATION_MS）書き込みを待つ。
 * 「元に戻す」なら何も書かない。待てるのは 1 つだけ（知らせが 1 つだけのため）。画面を離れるときは、待っている分を書く
 */
export function usePendingRemoval<Actions>({ removeItem, actions }: UsePendingRemovalOptions<Actions>) {
  const { showToast, dismissToast, showError } = useToast()
  // 外した商品の ID（一覧から隠す）。外すのを待っている間と、書き込んだ後も隠す
  const [hiddenIds, setHiddenIds] = useState<ReadonlySet<string>>(() => new Set())
  const pending = useRef<{ id: string; toastId: number | null; timer: ReturnType<typeof setTimeout> } | null>(null)
  // 書き込み中の「外す」（すべて）。完了などは、これが終わるのを待ってから進む
  const writes = useRef<Promise<boolean>>(Promise.resolve(true))

  const unhide = useCallback((id: string) => {
    setHiddenIds((prev) => {
      const next = new Set(prev)
      next.delete(id)
      return next
    })
  }, [])

  const write = useCallback(
    async (id: string): Promise<boolean> => {
      try {
        await removeItem(id)
      } catch (error) {
        console.error("Failed to remove item:", error)
        unhide(id)
        showError("リストから外せませんでした")
        return false
      }
      return true
    },
    [removeItem, showError, unhide]
  )

  /**
   * 待っている「外す」をすぐ書き、書き込み中のものも含めて終わるまで待つ。
   * どれかが書けなかったら（商品は一覧に戻る）false を返す
   */
  const flush = useCallback(async (): Promise<boolean> => {
    const target = pending.current
    if (target) {
      pending.current = null
      clearTimeout(target.timer)
      // もう元に戻せないので、「元に戻す」の知らせを閉じる（出ていれば）
      if (target.toastId !== null) dismissToast(target.toastId)
      // 書き込みはすぐ始め、書き込み中のほかの分とまとめて待てるようにする
      writes.current = Promise.all([writes.current, write(target.id)]).then(([a, b]) => a && b)
    }
    const current = writes.current
    const ok = await current
    // 終わった失敗は次に持ち越さない（失敗は知らせ済みで、商品は一覧に戻っている）
    if (writes.current === current) writes.current = Promise.resolve(true)
    return ok
  }, [dismissToast, write])

  // 画面を離れるときは、待っている「外す」を書く（最新の関数を ref で持つ）
  const flushRef = useRef(flush)
  useEffect(() => {
    flushRef.current = flush
  }, [flush])
  useEffect(() => {
    return () => {
      void flushRef.current()
    }
  }, [])

  const remove = (item: RemovalTarget) => {
    // 同じ商品を二度外さない（スワイプの途中でボタンも押したときなど）
    if (hiddenIds.has(item.id) || pending.current?.id === item.id) return

    // 前に待っていた分はすぐ書く（知らせは後の分に置き換わる）
    void flush()

    setHiddenIds((prev) => new Set(prev).add(item.id))
    const target = {
      id: item.id,
      toastId: null as number | null,
      timer: setTimeout(() => void flush(), TOAST_DURATION_MS),
    }
    pending.current = target
    target.toastId = showToast({
      message: `「${item.name}」をリストから外しました`,
      action: {
        label: "元に戻す",
        onClick: () => {
          if (pending.current !== target) return
          pending.current = null
          clearTimeout(target.timer)
          unhide(target.id)
        },
      },
    })
  }

  /**
   * 待っている・書き込み中の「外す」が終わってから action を実行する。
   * action には、usePendingRemoval に渡した操作と、すべて書けたか（書けなかった商品は一覧に戻っている）を渡す
   */
  const runAfterRemovals = async <T>(action: (actions: Actions, allRemoved: boolean) => T | Promise<T>): Promise<T> => {
    const allRemoved = await flush()
    return action(actions, allRemoved)
  }

  return { hiddenIds, remove, runAfterRemovals }
}
