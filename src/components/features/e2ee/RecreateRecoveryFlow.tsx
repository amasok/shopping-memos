"use client"

import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/Button"
import { serverErrorCode } from "@/lib/trpcError"
import { createRecoveryWrap, type OpenedKeys } from "@/modules/e2ee/application/client/keyOperations"
import { deriveAuthKey, generateRecoveryKey } from "@/modules/e2ee/domain/crypto"
import { ErrorText, KeyDialog, StepActions, StepHeading } from "./KeyDialog"
import { E2EE_MESSAGES } from "./messages"
import { RecoveryKeyConfirm, RecoveryKeyDisplay } from "./RecoveryKeySteps"
import { UnlockPanel } from "./UnlockPanel"
import type { E2eeApi, KeySet } from "./useE2eeApi"

type Step = "unlock" | "recovery" | "confirm" | "saving" | "retry" | "done"

/**
 * 復旧キーを作り直す（#299 の段階 2）。その場で鍵を開き直してから、新しい復旧キーの包みに差し替える。
 * 控えを確かめるまではサーバーに送らないので、途中でやめれば今までの復旧キーを使える
 */
export function RecreateRecoveryFlow({
  userId,
  keySet,
  api,
  onClose,
}: {
  userId: string
  keySet: KeySet
  api: E2eeApi
  onClose: () => void
}) {
  const [step, setStep] = useState<Step>("unlock")
  const [recoveryKey, setRecoveryKey] = useState("")
  const [error, setError] = useState<string | null>(null)
  /** 送る内容。送れたか分からないときは、同じ内容で確かめて送り直す */
  const prepared = useRef<{ authKey: string; wrapped: string } | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      prepared.current = null
    }
  }, [])

  async function prepare(opened: OpenedKeys) {
    const { accountKey, generation } = opened
    try {
      const { secret, text } = await generateRecoveryKey()
      const wrapped = await createRecoveryWrap({ userId, generation, accountKey, recoverySecret: secret })
      secret.fill(0)
      const authKey = await deriveAuthKey(accountKey, userId)
      if (!mounted.current) return
      prepared.current = { authKey, wrapped }
      setRecoveryKey(text)
      setStep("recovery")
    } finally {
      accountKey.fill(0)
    }
  }

  /** 新しい包みがもうサーバーにあるか（応答だけが届かなかったとき） */
  async function isSaved(wrapped: string): Promise<boolean> {
    const current = await api.getKeySet()
    return current?.wraps.some((wrap) => wrap.kind === "recovery" && wrap.wrapped === wrapped) ?? false
  }

  async function send() {
    const input = prepared.current
    if (!input) return
    const isRetry = step === "retry"
    setStep("saving")
    setError(null)
    try {
      if (!isRetry || !(await isSaved(input.wrapped))) await api.replaceRecovery(input)
    } catch (cause) {
      const code = serverErrorCode(cause)
      const saved = code === null && (await isSaved(input.wrapped).catch(() => false))
      if (!saved) {
        setError(code === "TOO_MANY_REQUESTS" ? E2EE_MESSAGES.rateLimited : E2EE_MESSAGES.recreateUncertain)
        setStep("retry")
        return
      }
    }
    prepared.current = null
    setRecoveryKey("")
    setStep("done")
  }

  return (
    <KeyDialog
      title="復旧キーを作り直す"
      testId="recreate-recovery"
      onClose={step === "saving" ? undefined : onClose}
      closeLabel={step === "done" ? "閉じる" : "やめる"}
    >
      <div className="flex flex-1 flex-col" key={step}>
        {step === "unlock" && (
          <UnlockPanel
            userId={userId}
            keySet={keySet}
            api={api}
            heading="はじめに、暗号化の鍵を開きます"
            description="作り直すと、今までの復旧キーは使えなくなります。新しい復旧キーの控えを確かめるまでは、今までの復旧キーを使えます。"
            onOpened={prepare}
          />
        )}
        {step === "recovery" && <RecoveryKeyDisplay recoveryKey={recoveryKey} onNext={() => setStep("confirm")} />}
        {step === "confirm" && (
          <RecoveryKeyConfirm
            recoveryKey={recoveryKey}
            onConfirmed={() => void send()}
            onBack={() => setStep("recovery")}
          />
        )}
        {step === "saving" && (
          <p role="status" className="my-auto text-center text-base text-gray-700">
            復旧キーを差し替えています
          </p>
        )}
        {step === "retry" && (
          <>
            <StepHeading>復旧キーを差し替えられませんでした</StepHeading>
            {error && <ErrorText>{error}</ErrorText>}
            <StepActions>
              <Button size="lg" className="w-full" onClick={() => void send()} data-testid="recreate-retry">
                もう一度送る
              </Button>
            </StepActions>
          </>
        )}
        {step === "done" && (
          <div className="flex flex-1 flex-col" data-testid="recreate-done">
            <StepHeading>復旧キーを作り直しました</StepHeading>
            <p className="mt-2 text-sm leading-relaxed text-gray-700">
              今までの復旧キーは使えません。古い控えは破棄してください。
            </p>
            <StepActions>
              <Button size="lg" className="w-full" onClick={onClose}>
                設定に戻る
              </Button>
            </StepActions>
          </div>
        )}
      </div>
    </KeyDialog>
  )
}
