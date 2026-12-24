"use client"

import { type ReactNode, useEffect, useRef, useState } from "react"
import { useExclusive } from "@/hooks/useExclusive"
import { BottomSheet } from "./BottomSheet"
import { Button, type ButtonProps } from "./Button"

export interface ConfirmAction {
  label: string
  /** 処理中のボタンの文。なければ label のまま */
  busyLabel?: string
  variant?: ButtonProps["variant"]
  disabled?: boolean
  /**
   * 押したときの処理。できたら true、できなかったら false を返す。
   * できたら、開き直すまで二度と走らせない（閉じるか、画面を移るのは呼ぶ側）。できなければ開いたままで、また押せる
   */
  onConfirm: () => Promise<boolean>
  testId?: string
}

export interface ConfirmSheetProps {
  isOpen: boolean
  /** 処理中は呼ばない（閉じるボタン・背景・Esc も効かない） */
  onClose: () => void
  title: string
  /** 処理中に押せなくするものがあれば、処理中かどうかを受け取る関数にする */
  children: ReactNode | ((isBusy: boolean) => ReactNode)
  /** シートの中に出す失敗の文。トーストで知らせるなら渡さない */
  error?: { message: string | null; testId?: string }
  actions: ConfirmAction[]
  /** ボタンを縦に並べ、キャンセルを最後に置く */
  isStacked?: boolean
  testId?: string
  cancelTestId?: string
}

/** 取り消せない操作の確認のシート（#388）。どのボタンも、同時には 1 つだけ走らせる */
export function ConfirmSheet({
  isOpen,
  onClose,
  title,
  children,
  error,
  actions,
  isStacked = false,
  testId,
  cancelTestId,
}: ConfirmSheetProps) {
  const { run, isRunning } = useExclusive()
  // 済んだか。判定は ref で行い（描き直す前に押されても走らせない）、state は表示に使う
  const isDoneRef = useRef(false)
  const [isDone, setIsDone] = useState(false)
  const [running, setRunning] = useState<number | null>(null)
  const isBusy = isRunning || isDone

  const [prevIsOpen, setPrevIsOpen] = useState(isOpen)
  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen)
    if (isOpen) setIsDone(false)
  }
  useEffect(() => {
    if (isOpen) isDoneRef.current = false
  }, [isOpen])

  const confirm = (index: number) =>
    run(async () => {
      // 閉じる動きの間に押されても走らせない
      if (!isOpen || isDoneRef.current) return
      setRunning(index)
      isDoneRef.current = await actions[index].onConfirm()
      setIsDone(isDoneRef.current)
    })

  const close = () => {
    if (!isBusy) onClose()
  }

  const cancelButton = (
    <Button
      variant="ghost"
      className={isStacked ? "w-full" : "flex-1"}
      onClick={close}
      disabled={isBusy}
      data-testid={cancelTestId}
    >
      キャンセル
    </Button>
  )

  return (
    <BottomSheet isOpen={isOpen} onClose={close} title={title}>
      <div className="space-y-4" data-testid={testId}>
        {typeof children === "function" ? children(isBusy) : children}
        {error?.message && (
          <p role="alert" className="text-sm text-red-700" data-testid={error.testId}>
            {error.message}
          </p>
        )}
        <div className={isStacked ? "space-y-2" : "flex gap-2 pt-2"}>
          {!isStacked && cancelButton}
          {actions.map((action, index) => (
            <Button
              // 失敗のあとに文が変わっても、同じボタンのままにする
              key={index}
              variant={action.variant ?? "danger"}
              className={isStacked ? "w-full" : "flex-1"}
              onClick={() => void confirm(index)}
              disabled={isBusy || action.disabled}
              data-testid={action.testId}
            >
              {isBusy && running === index ? (action.busyLabel ?? action.label) : action.label}
            </Button>
          ))}
          {isStacked && cancelButton}
        </div>
      </div>
    </BottomSheet>
  )
}
