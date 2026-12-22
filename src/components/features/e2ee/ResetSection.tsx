"use client"

import { useState, type FormEvent } from "react"
import { Button, ConfirmDialog } from "@/components/ui"
import { Input } from "@/components/ui/Input"
import { SESSION_NOT_FRESH } from "@/lib/auth/passkey"
import { resetUserDbAfter, UnsentChangesError } from "@/lib/auth/deviceCleanup"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deriveAuthKey } from "@/modules/e2ee/domain/crypto"
import { E2EE_ERRORS, E2EE_RESET_CONFIRMATION } from "@/shared/schemas/e2ee"
import { ErrorText, KeyDialog, LossWarning, StepActions, StepHeading } from "./KeyDialog"
import { E2EE_MESSAGES, formatDateTime } from "./messages"
import { UnlockPanel } from "./UnlockPanel"
import { serverErrorCode, type E2eeApi, type KeySet } from "./useE2eeApi"

const REAUTH_URL = `/login?${new URLSearchParams({ reauth: "1", callbackUrl: "/settings" }).toString()}`

/** 作り直しの申し込みの状態。期限を過ぎた申し込みは、ないものとして扱う */
export function resetState(keySet: KeySet, now: number = Date.now()): "none" | "waiting" | "executable" {
  const { resetExecuteAfter, resetExpiresAt } = keySet
  if (!resetExecuteAfter || !resetExpiresAt || now >= new Date(resetExpiresAt).getTime()) return "none"
  return now >= new Date(resetExecuteAfter).getTime() ? "executable" : "waiting"
}

function resetErrorMessage(error: unknown): string {
  if (error instanceof UnsentChangesError) {
    return `まだ送っていない変更が ${error.count} 件あります。同期が終わるのを待つか、送信できなかった変更を破棄してから、もう一度お試しください`
  }
  switch (serverErrorCode(error)) {
    case null:
      return E2EE_MESSAGES.network
    case "TOO_MANY_REQUESTS":
      return E2EE_MESSAGES.rateLimited
    case E2EE_ERRORS.resetCooldown:
      return "取り消してから 30 日の間は、新しく申し込めません"
    case E2EE_ERRORS.resetTooEarly:
      return "まだ実行できる日になっていません"
    case E2EE_ERRORS.resetExpired:
    case E2EE_ERRORS.resetNotRequested:
      return "申し込みは取り消されたか、期限を過ぎて無効になりました"
    default:
      return "できませんでした。もう一度お試しください"
  }
}

/** ログインから 10 分を過ぎていたときの案内 */
function ReauthNotice() {
  return (
    <div className="mt-3 rounded-lg bg-amber-50 p-3" data-testid="reset-reauth">
      <p className="text-sm text-gray-800">
        安全のため、もう一度ログインしてください（この操作は、ログインから 10 分以内だけできます）
      </p>
      <Button
        type="button"
        size="sm"
        className="mt-2"
        // ログイン画面は読み込み直して開く（ほかのログインの導線と同じ）
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        onClick={() => window.location.assign(REAUTH_URL)}
      >
        ログインし直す
      </Button>
    </div>
  )
}

interface ResetProps {
  userId: string
  keySet: KeySet
  api: E2eeApi
  disabled: boolean
}

/** 申し込みがあるときの知らせ（日付・取り消し・実行） */
export function ResetPendingNotice({
  userId,
  keySet,
  api,
  disabled,
  onDeviceDataLeft,
}: ResetProps & {
  /** サーバーでは消えたが、端末のデータを消せなかった（実行の後はこの知らせごと消えるので、外で出す） */
  onDeviceDataLeft: () => void
}) {
  const [cancelling, setCancelling] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reauth, setReauth] = useState(false)
  const state = resetState(keySet)
  if (state === "none" || !keySet.resetExecuteAfter || !keySet.resetExpiresAt) return null

  /** 応答だけが届かなかったときは、世代が上がったかで、実行されたかを確かめる */
  async function executeOnServer() {
    try {
      await api.executeReset()
    } catch (cause) {
      // 前に押したときの応答が届いていなければ、もう一度押したときは「申し込みがない」と返る
      const code = serverErrorCode(cause)
      if (code !== null && code !== E2EE_ERRORS.resetNotRequested) throw cause
      const current = await api.getKeySet()
      if (!current || current.generation === keySet.generation) throw cause
    }
  }

  async function execute() {
    if (busy) return
    setBusy(true)
    setError(null)
    setReauth(false)
    let executed = false
    try {
      await resetUserDbAfter(userId, async () => {
        await executeOnServer()
        executed = true
      })
      keyVault.clear()
      // 端末のデータを空にしたので、読み込み直して最初から同期する
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign("/")
    } catch (cause) {
      if (executed) {
        onDeviceDataLeft()
      } else if (serverErrorCode(cause) === SESSION_NOT_FRESH) setReauth(true)
      else setError(resetErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-3 rounded-lg border-2 border-red-600 bg-red-50 p-3" data-testid="reset-pending">
      <p className="text-sm font-bold leading-relaxed text-red-800">
        個人のデータを消す申し込みがあります。{formatDateTime(keySet.resetExecuteAfter)} から{" "}
        {formatDateTime(keySet.resetExpiresAt)} までの間に実行できます。心当たりがなければ取り消してください
      </p>
      {error && <ErrorText>{error}</ErrorText>}
      {reauth && <ReauthNotice />}
      <Button
        size="md"
        variant="secondary"
        className="mt-3 w-full"
        disabled={disabled || busy}
        onClick={() => setCancelling(true)}
        data-testid="reset-cancel"
      >
        申し込みを取り消す
      </Button>
      {state === "executable" && (
        <Button
          size="md"
          variant="danger"
          className="mt-2 w-full"
          disabled={disabled || busy}
          onClick={() => setConfirming(true)}
          data-testid="reset-execute"
        >
          個人のデータを消して作り直す
        </Button>
      )}
      <ConfirmDialog
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => void execute()}
        title="個人のデータを消して作り直す"
        message="個人の商品・タグ・リスト・購入履歴をすべて消します。消したデータは、運営にも戻せません。グループのデータは残ります。ほかの端末でも使っているときは、その端末でいちどログアウトしてください"
        confirmLabel="消して作り直す"
        confirmVariant="danger"
      />
      {cancelling && (
        <KeyDialog
          title="申し込みの取り消し"
          testId="reset-cancel-dialog"
          onClose={() => setCancelling(false)}
          closeLabel="やめる"
        >
          <UnlockPanel
            userId={userId}
            keySet={keySet}
            api={api}
            heading="鍵を開いて、申し込みを取り消します"
            onOpened={async ({ accountKey }) => {
              try {
                await api.cancelReset({ authKey: await deriveAuthKey(accountKey, userId) })
              } catch (cause) {
                setError(resetErrorMessage(cause))
              } finally {
                accountKey.fill(0)
                setCancelling(false)
              }
            }}
          />
        </KeyDialog>
      )}
    </div>
  )
}

/** 作り直しの申し込みの入口。確認の文字を打たせる */
export function ResetRequest({ api, disabled }: Pick<ResetProps, "api" | "disabled">) {
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reauth, setReauth] = useState(false)

  function close() {
    setOpen(false)
    setValue("")
    setError(null)
    setReauth(false)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || value.trim() !== E2EE_RESET_CONFIRMATION) return
    setBusy(true)
    setError(null)
    setReauth(false)
    try {
      await api.requestReset({ confirmation: E2EE_RESET_CONFIRMATION })
      close()
    } catch (cause) {
      if (serverErrorCode(cause) === SESSION_NOT_FRESH) setReauth(true)
      else setError(resetErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="mt-4 border-t border-gray-100 pt-3">
      <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold text-gray-700" data-testid="reset-details">
        パスキーと復旧キーを両方なくしたとき
      </summary>
      <p className="text-sm leading-relaxed text-gray-700">
        個人のデータを消して、新しい鍵で始め直せます。申し込んでから 7
        日後に実行できるようになります。いまは、鍵を開けなくても個人のデータを使えるので、急いで作り直す必要はありません。
      </p>
      <Button
        variant="ghost"
        className="mt-2 w-full text-red-600 hover:bg-red-50 hover:text-red-700"
        disabled={disabled}
        onClick={() => setOpen(true)}
        data-testid="reset-open"
      >
        個人のデータを消して作り直す
      </Button>
      {open && (
        <KeyDialog title="作り直しの申し込み" testId="reset-request" onClose={busy ? undefined : close} closeLabel="やめる">
          <form onSubmit={submit} className="flex flex-1 flex-col" noValidate>
            <StepHeading>個人のデータを消して作り直します</StepHeading>
            <LossWarning>消したデータは、運営にも戻せません</LossWarning>
            <h3 className="mt-4 text-sm font-bold text-gray-900">消えるもの</h3>
            <p className="mt-1 text-sm leading-relaxed text-gray-700">
              個人の商品・タグ・リスト・購入履歴と、今の暗号化の鍵
            </p>
            <h3 className="mt-3 text-sm font-bold text-gray-900">残るもの</h3>
            <p className="mt-1 text-sm leading-relaxed text-gray-700">グループのデータとアカウント</p>
            <p className="mb-4 mt-3 text-sm leading-relaxed text-gray-700">
              申し込んでも、すぐには消えません。7 日後から 7
              日の間に、この設定画面で実行します。それまでは、鍵を開けば取り消せます。
            </p>
            <Input
              id="reset-confirmation"
              label={`「${E2EE_RESET_CONFIRMATION}」と入力してください`}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="off"
              data-testid="reset-confirmation"
            />
            {error && <ErrorText>{error}</ErrorText>}
            {reauth && <ReauthNotice />}
            <StepActions>
              <Button
                type="submit"
                variant="danger"
                size="lg"
                className="w-full"
                disabled={busy || value.trim() !== E2EE_RESET_CONFIRMATION}
                data-testid="reset-submit"
              >
                作り直しを申し込む
              </Button>
            </StepActions>
          </form>
        </KeyDialog>
      )}
    </details>
  )
}
