"use client"

import { useRef, useState } from "react"
import { KeyRound } from "lucide-react"
import { Button } from "@/components/ui/Button"
import { useAuth } from "@/contexts/AuthContext"
import { authClient } from "@/infrastructure/auth/client"
import { supportsWebAuthn } from "@/lib/auth/webauthnSupport"
import { isPasskeyEnabled } from "@/lib/featureFlags"
import { serverErrorCode } from "@/lib/trpcError"
import { prepareIdentityInBackground } from "@/modules/e2ee/application/client/identityRegistration"
import { createKeySet, type OpenedKeys, type PasskeyPrf } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { generateRecoveryKey, type Bytes } from "@/modules/e2ee/domain/crypto"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { evaluatePrf } from "@/modules/e2ee/infrastructure/webauthnPrf"
import { E2EE_ERRORS, SESSION_USER_CHANGED, type E2eeSetupInput } from "@/shared/schemas/e2ee"
import { ErrorText, KeyDialog, LossWarning, SettingsLink, StepActions, StepHeading } from "./KeyDialog"
import { E2EE_MESSAGES, NOT_PROTECTED, PROTECTED } from "./messages"
import { RecoveryKeyConfirm, RecoveryKeyDisplay } from "./RecoveryKeySteps"
import type { E2eeApi, KeySet } from "./useE2eeApi"

/**
 * intro 説明 → recovery 復旧キー → confirm 控えの確かめ → passkey パスキーで開けるようにする → saving 送信 → done。
 * lost はほかの端末に負けたとき、retry は送れたか分からないとき
 */
type Step = "intro" | "recovery" | "confirm" | "passkey" | "saving" | "retry" | "done" | "lost"

/** 復旧キーを見せた後で、まだ鍵がサーバーにない手順。やめると、見せた復旧キーは使えない */
const DISCARDS_KEY: readonly Step[] = ["recovery", "confirm", "passkey"]

export interface KeySetupFlowProps {
  userId: string
  api: E2eeApi
  /** 閉じた。completed は鍵の準備が済んだか */
  onClose: (completed: boolean) => void
  /** 鍵の組がもうあった（ほかの端末が先に準備した）。解除へ進む */
  onExisting: (keySet: KeySet) => void
  /** 準備を終えるまで閉じられない（ログインの後）。途中でやめると、説明に戻る */
  required?: boolean
}

/**
 * 鍵の準備（#299。design-recovery.md の「鍵の準備」）。
 * 鍵は端末で作り、サーバーには包みとハッシュだけを送る。鍵が開くと、同期がデータの暗号化を始める
 */
export function KeySetupFlow({ userId, api, onClose, onExisting, required = false }: KeySetupFlowProps) {
  const { refresh } = useAuth()
  const { data: passkeyList } = authClient.useListPasskeys()
  const [step, setStep] = useState<Step>("intro")
  const [recoveryKey, setRecoveryKey] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [askLeave, setAskLeave] = useState(false)
  const [passkeyReady, setPasskeyReady] = useState(false)
  const generation = useRef(1)
  /** 準備を始めたときの keyVault.epoch() */
  const openedAt = useRef("")
  const recoverySecret = useRef<Bytes | null>(null)
  /** 送る内容。送れたか分からないときは、同じ内容を送り直す（サーバーは同じ準備の送り直しに成功を返す） */
  const prepared = useRef<{ input: E2eeSetupInput; opened: OpenedKeys } | null>(null)

  const ownPasskeyIds = (Array.isArray(passkeyList) ? passkeyList : []).map((p) => p.credentialID)

  function discardSecrets() {
    recoverySecret.current?.fill(0)
    recoverySecret.current = null
    prepared.current?.opened.accountKey.fill(0)
    prepared.current = null
    keyVault.clearPendingPrfs()
    setRecoveryKey("")
  }

  function close(completed: boolean) {
    discardSecrets()
    if (required && !completed) {
      setAskLeave(false)
      setError(null)
      setStep("intro")
    } else onClose(completed)
  }

  /** 別のタブで利用者が替わっていた。準備を止めて、画面のほうを今の利用者に合わせる */
  function stopForChangedUser(message: string) {
    discardSecrets()
    setError(message)
    setStep("intro")
    void refresh()
  }

  /** 残っている鍵の組を読んで解除へ進む */
  async function openExisting() {
    setBusy(true)
    setError(null)
    try {
      const keySet = await api.getKeySet()
      if (keySet?.ready) onExisting(keySet)
      else setStep("intro")
    } catch (cause) {
      if (serverErrorCode(cause) === SESSION_USER_CHANGED) stopForChangedUser(E2EE_MESSAGES.userChanged)
      else setError(E2EE_MESSAGES.network)
    } finally {
      setBusy(false)
    }
  }

  async function start() {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      // 復旧キーを見せる直前に、鍵の組がまだないことを確かめる
      const keySet = await api.getKeySet()
      if (keySet?.ready) {
        onExisting(keySet)
        return
      }
      openedAt.current = keyVault.epoch(userId)
      generation.current = keySet?.generation ?? 1
      const { secret, text } = await generateRecoveryKey()
      recoverySecret.current = secret
      setRecoveryKey(text)
      setStep("recovery")
    } catch (cause) {
      if (serverErrorCode(cause) === SESSION_USER_CHANGED) stopForChangedUser(E2EE_MESSAGES.userChanged)
      else setError(E2EE_MESSAGES.network)
    } finally {
      setBusy(false)
    }
  }

  function afterConfirm() {
    const pending: PasskeyPrf[] = []
    for (const prf of keyVault.takePendingPrfs()) {
      if (ownPasskeyIds.includes(prf.credentialId)) pending.push(prf)
      else prf.output.fill(0)
    }
    if (pending.length > 0) void prepareAndSend(pending)
    else if (isPasskeyEnabled() && supportsWebAuthn() && ownPasskeyIds.length > 0) setStep("passkey")
    else void prepareAndSend([])
  }

  async function checkPasskey() {
    if (busy) return
    setBusy(true)
    setError(null)
    const result = await evaluatePrf(ownPasskeyIds)
    setBusy(false)
    if (result.status === "ok") await prepareAndSend([result.prf])
    else setError(result.status === "cancelled" ? E2EE_MESSAGES.passkeyCancelled : E2EE_MESSAGES.passkeyUnsupported)
  }

  async function prepareAndSend(passkeys: readonly PasskeyPrf[]) {
    const secret = recoverySecret.current
    if (!secret) {
      for (const prf of passkeys) prf.output.fill(0)
      return
    }
    setStep("saving")
    try {
      prepared.current = await createKeySet({
        userId,
        generation: generation.current,
        recoverySecret: secret,
        passkeys,
      })
    } catch {
      setError(E2EE_MESSAGES.network)
      setStep("passkey")
      return
    } finally {
      for (const prf of passkeys) prf.output.fill(0)
    }
    await send()
  }

  async function send() {
    const current = prepared.current
    if (!current) return
    setStep("saving")
    setError(null)
    try {
      await api.setup(current.input)
    } catch (cause) {
      const code = serverErrorCode(cause)
      if (code === SESSION_USER_CHANGED) {
        stopForChangedUser(E2EE_MESSAGES.userChangedAfterRecovery)
        return
      }
      if (code === E2EE_ERRORS.keysExist || code === E2EE_ERRORS.keyOutdated) {
        discardSecrets()
        setStep("lost")
        return
      }
      if (code === E2EE_ERRORS.passkeyNotFound && current.input.passkeyWraps.length > 0) {
        // 途中で消したパスキーの包みは入らない（全部取り消される）。復旧キーだけで準備する
        prepared.current = { ...current, input: { ...current.input, passkeyWraps: [] } }
        await send()
        return
      }
      setError(code === "TOO_MANY_REQUESTS" ? E2EE_MESSAGES.rateLimited : E2EE_MESSAGES.setupUncertain)
      setStep("retry")
      return
    }
    const byPasskey = current.input.passkeyWraps.length > 0
    setPasskeyReady(byPasskey)
    await deviceKeys.hold(userId, current.opened, byPasskey ? "prf" : "persistent", openedAt.current)
    void prepareIdentityInBackground(api, userId, current.opened)
    discardSecrets()
    setStep("done")
  }

  function requestClose() {
    if (step === "done") close(true)
    else if (DISCARDS_KEY.includes(step)) setAskLeave(true)
    else close(false)
  }

  const closable =
    step !== "saving" && step !== "lost" && !askLeave && !busy && !(required && step === "intro")
  const leaveLabel = required ? "やめる" : "あとで"

  return (
    <KeyDialog
      title="暗号化の準備"
      testId="key-setup"
      onClose={closable ? requestClose : undefined}
      closeLabel={step === "done" ? "閉じる" : leaveLabel}
    >
      {askLeave ? (
        <div className="flex flex-1 flex-col" key="leave">
          <StepHeading>準備をやめますか？</StepHeading>
          <p className="mt-2 text-sm leading-relaxed text-gray-700">
            いまやめると、表示した復旧キーは使えません。控えたものは破棄してください。次に準備するときに、新しい復旧キーを表示します。
          </p>
          <StepActions>
            <Button size="lg" className="w-full" onClick={() => setAskLeave(false)} data-testid="key-setup-continue">
              準備を続ける
            </Button>
            <Button
              variant="ghost"
              size="lg"
              className="w-full"
              onClick={() => close(false)}
              data-testid="key-setup-leave"
            >
              やめる
            </Button>
          </StepActions>
        </div>
      ) : (
        <div className="flex flex-1 flex-col" key={step} data-testid={`key-setup-${step}`}>
          {step === "intro" && (
            <>
              <StepHeading>個人のリストや商品を、あなただけが読めるようにします</StepHeading>
              <p className="mt-2 text-sm leading-relaxed text-gray-700">
                そのための「暗号化の鍵」を、この端末で準備します。{E2EE_MESSAGES.startsAfterSetup}。
              </p>
              <LossWarning>{E2EE_MESSAGES.loss}</LossWarning>
              <h3 className="mt-5 text-sm font-bold text-gray-900">守られるもの</h3>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed text-gray-700">
                {PROTECTED.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
              <h3 className="mt-4 text-sm font-bold text-gray-900">守られないもの</h3>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed text-gray-700">
                {NOT_PROTECTED.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
              {error && <ErrorText>{error}</ErrorText>}
              <StepActions>
                <p className="text-sm text-gray-600">次の画面で復旧キーを表示します。控えるものを用意してください。</p>
                <Button
                  size="lg"
                  className="w-full"
                  disabled={busy}
                  onClick={() => void start()}
                  data-testid="key-setup-start"
                >
                  準備を始める
                </Button>
                {required && <SettingsLink testId="setup-to-settings">設定へ</SettingsLink>}
              </StepActions>
            </>
          )}

          {step === "recovery" && <RecoveryKeyDisplay recoveryKey={recoveryKey} onNext={() => setStep("confirm")} />}

          {step === "confirm" && (
            <RecoveryKeyConfirm recoveryKey={recoveryKey} onConfirmed={afterConfirm} onBack={() => setStep("recovery")} />
          )}

          {step === "passkey" && (
            <>
              <StepHeading>パスキーでも開けるようにします</StepHeading>
              <p className="mt-2 text-sm leading-relaxed text-gray-700">
                いつものパスキーで確かめると、次から復旧キーを入力せずに鍵を開けます。
              </p>
              {error && <ErrorText>{error}</ErrorText>}
              <StepActions>
                <Button
                  size="lg"
                  className="w-full"
                  disabled={busy}
                  onClick={() => void checkPasskey()}
                  data-testid="key-setup-passkey-check"
                >
                  <KeyRound className="mr-2 h-5 w-5" />
                  パスキーで確かめる
                </Button>
                <Button
                  variant="ghost"
                  size="lg"
                  className="w-full"
                  disabled={busy}
                  onClick={() => void prepareAndSend([])}
                  data-testid="key-setup-passkey-skip"
                >
                  復旧キーだけで準備する
                </Button>
              </StepActions>
            </>
          )}

          {step === "saving" && (
            <p role="status" className="my-auto text-center text-base text-gray-700">
              準備しています
            </p>
          )}

          {step === "retry" && (
            <>
              <StepHeading>準備を送れませんでした</StepHeading>
              {error && <ErrorText>{error}</ErrorText>}
              <p className="mt-3 text-sm leading-relaxed text-gray-700">
                「{leaveLabel}」を選んだ後に、もう一度準備の画面で新しい復旧キーが表示されたら、いまの控えは使えません。新しいほうを控えてください。
              </p>
              <StepActions>
                <Button size="lg" className="w-full" onClick={() => void send()} data-testid="key-setup-retry-send">
                  もう一度送る
                </Button>
              </StepActions>
            </>
          )}

          {step === "lost" && (
            <>
              <StepHeading>ほかの端末で準備が済んでいました</StepHeading>
              <p className="mt-3 text-base font-bold leading-relaxed text-red-700" data-testid="key-setup-lost-message">
                {E2EE_MESSAGES.setupLost}
              </p>
              <p className="mt-2 text-sm leading-relaxed text-gray-700">
                先に準備した端末で控えた復旧キーか、パスキーで鍵を開きます。
              </p>
              {error && <ErrorText>{error}</ErrorText>}
              <StepActions>
                <Button
                  size="lg"
                  className="w-full"
                  disabled={busy}
                  onClick={() => void openExisting()}
                  data-testid="key-setup-open-existing"
                >
                  鍵を開く画面へ
                </Button>
              </StepActions>
            </>
          )}

          {step === "done" && (
            <>
              <StepHeading>暗号化の鍵を準備しました</StepHeading>
              <p className="mt-2 text-sm leading-relaxed text-gray-700" data-testid="key-setup-result">
                {passkeyReady
                  ? "この鍵は、パスキーか復旧キーで開けます。"
                  : "この鍵は、復旧キーで開けます。パスキーで開けるようにするには、設定の「暗号化」から追加できます。"}
              </p>
              <LossWarning>{E2EE_MESSAGES.loss}</LossWarning>
              <p className="mt-3 text-sm leading-relaxed text-gray-700">
                {E2EE_MESSAGES.started}。使い方はこれまでと変わりません。
              </p>
              <StepActions>
                <Button size="lg" className="w-full" onClick={() => close(true)} data-testid="key-setup-done-close">
                  買い物メモに戻る
                </Button>
              </StepActions>
            </>
          )}
        </div>
      )}
    </KeyDialog>
  )
}
