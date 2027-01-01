"use client"

import { useEffect, useRef, useState } from "react"
import { PASTE_PATH } from "@/lib/routes"
import { takeSharedText } from "@/lib/sw/takeSharedText"
import type { ClippedText } from "@/shared/schemas/pasteLimits"

/**
 * 「共有」で開いたときに、受け取った文を Service Worker に 1 回だけ尋ねる（#493）。
 * 尋ね終わったら URL から from を外し、読み込み直しで尋ね直さないようにする。返すのは、答えを待っている間か
 */
export function useSharedText(isShared: boolean, onAnswer: (shared: ClippedText | null) => void): boolean {
  const [isAsking, setIsAsking] = useState(isShared)
  // StrictMode で effect が 2 回動いても、尋ねるのは 1 回だけ（2 回目には文がない）
  const hasAsked = useRef(false)
  const isMounted = useRef(false)
  const onAnswerRef = useRef(onAnswer)
  useEffect(() => {
    onAnswerRef.current = onAnswer
  })

  useEffect(() => {
    isMounted.current = true
    return () => {
      isMounted.current = false
    }
  }, [])

  useEffect(() => {
    if (!isShared || hasAsked.current) return
    hasAsked.current = true
    void takeSharedText().then((shared) => {
      // 待っている間にほかの画面へ移っていたら、その画面の URL を変えない
      if (!isMounted.current) return
      onAnswerRef.current(shared)
      setIsAsking(false)
      // router.replace はサーバーに尋ねるので、オフラインでは読み込み直しになって文が消える
      window.history.replaceState(null, "", PASTE_PATH)
    })
  }, [isShared])

  return isAsking
}
