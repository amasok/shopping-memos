"use client"

import { useState } from "react"
import { Button, ConfirmDialog } from "@/components/ui"
import { resolveResetCopy, type ResetCopyView } from "@/infrastructure/sync/resetCopy"
import { ErrorText, KeyDialog, LossWarning, SettingsLink, StepActions, StepHeading } from "./KeyDialog"
import { E2EE_MESSAGES } from "./messages"

/** 作り直しの前のデータを、新しい鍵で書き戻すか消すかを選ぶボタン（phase が ask・failed のとき） */
export function ResetCopyChoice({ userId, copy, disabled = false }: { userId: string; copy: ResetCopyView; disabled?: boolean }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  async function answer(choice: "restore" | "discard") {
    if (busy) return
    setBusy(true)
    setError(false)
    try {
      await resolveResetCopy(userId, copy, choice)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {error && <ErrorText>できませんでした。もう一度お試しください</ErrorText>}
      <Button
        size="lg"
        className="w-full"
        disabled={disabled || busy}
        onClick={() => void answer("restore")}
        data-testid="reset-copy-restore"
      >
        {copy.phase === "failed" ? "もう一度書き戻す" : "書き戻す"}
      </Button>
      <Button
        variant="ghost"
        size="lg"
        className="w-full text-red-600 hover:bg-red-50 hover:text-red-700"
        disabled={disabled || busy}
        onClick={() => setConfirming(true)}
        data-testid="reset-copy-discard"
      >
        書き戻さずに消す
      </Button>
      <ConfirmDialog
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => void answer("discard")}
        title="この端末に残ったデータを消す"
        message={`この端末に残っている個人のデータ ${copy.rowCount} 件を消します。消すと、運営にも戻せません`}
        confirmLabel="消す"
        confirmVariant="danger"
      />
    </>
  )
}

/** 作り直しの前のデータについて、起動したときに選んでもらう画面 */
export function ResetCopyDialog({ userId, copy, onLater }: { userId: string; copy: ResetCopyView; onLater: () => void }) {
  const failed = copy.phase === "failed"
  return (
    <KeyDialog
      title="作り直しの前のデータ"
      testId="reset-copy-dialog"
      onClose={failed ? onLater : undefined}
      closeLabel="あとで"
    >
      <div className="flex flex-1 flex-col">
        <StepHeading>{failed ? E2EE_MESSAGES.copyFailed(copy.failedCount ?? copy.rowCount) : E2EE_MESSAGES.copyAsk}</StepHeading>
        <p className="mt-3 text-sm leading-relaxed text-gray-700">
          {failed
            ? "この端末のデータは残してあります。もう一度書き戻すか、消すかを選んでください。"
            : `個人の商品・タグ・リストなど ${copy.rowCount} 件が、この端末に残っています。`}
        </p>
        <LossWarning>書き戻さずに消すと、運営にも戻せません</LossWarning>
        <StepActions>
          <ResetCopyChoice userId={userId} copy={copy} />
        </StepActions>
      </div>
    </KeyDialog>
  )
}

/** 端末に残った前のデータを片づけられなかったとき（容量が足りないなど） */
export function RetireFailedDialog({ onRetry }: { onRetry: () => void }) {
  return (
    <KeyDialog title="暗号化の鍵" testId="retire-failed">
      <div className="flex flex-1 flex-col">
        <StepHeading>この端末に残ったデータを片づけられませんでした</StepHeading>
        <p className="mt-3 text-sm leading-relaxed text-gray-700">
          個人のデータが作り直されました。前のデータを失わないように、片づくまで続きに進めません。端末の空き容量を確かめて、もう一度お試しください。
        </p>
        <StepActions>
          <Button size="lg" className="w-full" onClick={onRetry} data-testid="retire-retry">
            もう一度試す
          </Button>
          <SettingsLink testId="retire-to-settings">設定へ</SettingsLink>
        </StepActions>
      </div>
    </KeyDialog>
  )
}
