"use client"

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react"
import { Button, ConfirmDialog } from "@/components/ui"
import { Input } from "@/components/ui/Input"
import { SESSION_NOT_FRESH } from "@/lib/auth/passkey"
import { requestResetWithCopy, ResetCopySaveError, ResetCopyUnresolvedError } from "@/infrastructure/sync/resetCopy"
import { resetUserDbAfter } from "@/lib/auth/deviceCleanup"
import { formatJstDateTime } from "@/lib/format"
import { serverErrorCode } from "@/lib/trpcError"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deriveAuthKey } from "@/modules/e2ee/domain/crypto"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { userGroupKeyStore } from "@/modules/e2ee/infrastructure/groupKeyStore"
import { E2EE_ERRORS, E2EE_RESET_CONFIRMATION } from "@/shared/schemas/e2ee"
import { ErrorText, KeyDialog, LossWarning, StepActions, StepHeading } from "./KeyDialog"
import { E2EE_MESSAGES } from "./messages"
import { UnlockPanel } from "./UnlockPanel"
import type { E2eeApi, KeySet } from "./useE2eeApi"

const REAUTH_URL = `/login?${new URLSearchParams({ reauth: "1", callbackUrl: "/settings" }).toString()}`

/** 作り直しの申し込みの状態。期限を過ぎた申し込みは、ないものとして扱う */
export function resetState(keySet: KeySet, now: number = Date.now()): "none" | "waiting" | "executable" {
  const { resetExecuteAfter, resetExpiresAt } = keySet
  if (!resetExecuteAfter || !resetExpiresAt || now >= new Date(resetExpiresAt).getTime()) return "none"
  return now >= new Date(resetExecuteAfter).getTime() ? "executable" : "waiting"
}

/** 暗号化したグループに入っているか（この端末が知っている分。読めなければ、入っていないものとして今までどおりの文を出す） */
function useHasEncryptedGroup(userId: string): boolean {
  const [hasGroup, setHasGroup] = useState(false)
  useEffect(() => {
    let cancelled = false
    userGroupKeyStore(userId)
      .read()
      .then(
        ({ groups }) => {
          if (!cancelled) setHasGroup(groups.some(({ isMember, state }) => isMember && state !== "plain"))
        },
        () => {}
      )
    return () => {
      cancelled = true
    }
  }, [userId])
  return hasGroup
}

function resetErrorMessage(error: unknown): string {
  if (error instanceof ResetCopySaveError) return E2EE_MESSAGES.copySaveFailed
  if (error instanceof ResetCopyUnresolvedError) return E2EE_MESSAGES.copyUnresolved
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

/** 鍵を開いてもらって、申し込みを取り消す画面 */
function CancelResetDialog({
  userId,
  keySet,
  api,
  onClose,
  onError,
}: Omit<ResetProps, "disabled"> & { onClose: () => void; onError: (message: string) => void }) {
  return (
    <KeyDialog title="申し込みの取り消し" testId="reset-cancel-dialog" onClose={onClose} closeLabel="やめる">
      <UnlockPanel
        userId={userId}
        keySet={keySet}
        api={api}
        heading="鍵を開いて、申し込みを取り消します"
        onOpened={async ({ accountKey }) => {
          try {
            await api.cancelReset({ authKey: await deriveAuthKey(accountKey, userId) })
          } catch (cause) {
            onError(resetErrorMessage(cause))
          } finally {
            accountKey.fill(0)
            onClose()
          }
        }}
      />
    </KeyDialog>
  )
}

/** 鍵を開いた端末に、申し込みがあることを全画面で知らせる（他人が申し込んだときに、本人が気づいて取り消せるように） */
export function ResetAlertDialog({
  userId,
  keySet,
  api,
  onClose,
}: Omit<ResetProps, "disabled"> & { onClose: () => void }) {
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (cancelling) {
    return (
      <CancelResetDialog
        userId={userId}
        keySet={keySet}
        api={api}
        onClose={() => setCancelling(false)}
        onError={setError}
      />
    )
  }
  return (
    <KeyDialog title="作り直しの申し込み" testId="reset-alert" onClose={onClose}>
      <div className="flex flex-1 flex-col">
        <StepHeading>個人のデータを消す申し込みがあります</StepHeading>
        <LossWarning>
          {formatJstDateTime(keySet.resetExecuteAfter!)} に消えます。心当たりがなければ取り消してください
        </LossWarning>
        <p className="mt-4 text-sm leading-relaxed text-gray-700">
          この日から {formatJstDateTime(keySet.resetExpiresAt!)}{" "}
          までの間に、あなたのアカウントでログインしている人が、個人の商品・タグ・リスト・購入履歴を消せるようになります。心当たりがなければ、取り消してから、設定画面ですべての端末からログアウトしてください。
        </p>
        {error && <ErrorText>{error}</ErrorText>}
        <StepActions>
          <Button
            size="lg"
            className="w-full"
            onClick={() => {
              setError(null)
              setCancelling(true)
            }}
            data-testid="reset-alert-cancel"
          >
            取り消す
          </Button>
          <Button variant="ghost" size="lg" className="w-full" onClick={onClose} data-testid="reset-alert-close">
            閉じる
          </Button>
        </StepActions>
      </div>
    </KeyDialog>
  )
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
  /** 写しを残せなかったので、残さずに実行するかを選んでもらう */
  const [copyFailed, setCopyFailed] = useState(false)
  const [confirmingWithoutCopy, setConfirmingWithoutCopy] = useState(false)
  const hasEncryptedGroup = useHasEncryptedGroup(userId)
  const state = resetState(keySet)
  if (state === "none" || !keySet.resetExecuteAfter || !keySet.resetExpiresAt) return null

  /** 新しい世代を返す。応答だけが届かなかったときは、世代が上がったかで、実行されたかを確かめる */
  async function executeOnServer(): Promise<number> {
    try {
      return (await api.executeReset()).generation
    } catch (cause) {
      // 前に押したときの応答が届いていなければ、もう一度押したときは「申し込みがない」と返る
      const code = serverErrorCode(cause)
      if (code !== null && code !== E2EE_ERRORS.resetNotRequested) throw cause
      const current = await api.getKeySet()
      if (!current || current.generation === keySet.generation) throw cause
      return current.generation
    }
  }

  async function execute(withoutCopy: boolean) {
    if (busy) return
    setBusy(true)
    setError(null)
    setReauth(false)
    setCopyFailed(false)
    let executed = false
    try {
      await resetUserDbAfter(
        userId,
        async () => {
          const generation = await executeOnServer()
          executed = true
          return generation
        },
        { withoutCopy }
      )
      keyVault.clear()
      // 端末の個人のデータを片づけたので、読み込み直して最初から同期する（写しは、新しい鍵を準備した後に書き戻す）
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign("/")
    } catch (cause) {
      if (executed) {
        onDeviceDataLeft()
      } else if (serverErrorCode(cause) === SESSION_NOT_FRESH) setReauth(true)
      else {
        setCopyFailed(cause instanceof ResetCopySaveError)
        setError(resetErrorMessage(cause))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-3 rounded-lg border-2 border-red-600 bg-red-50 p-3" data-testid="reset-pending">
      <p className="text-sm font-bold leading-relaxed text-red-800">
        個人のデータを消す申し込みがあります。{formatJstDateTime(keySet.resetExecuteAfter)} から{" "}
        {formatJstDateTime(keySet.resetExpiresAt)} までの間に実行できます。心当たりがなければ取り消してください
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
      {state === "executable" && copyFailed && (
        <Button
          size="md"
          variant="ghost"
          className="mt-2 w-full text-red-600 hover:bg-red-50 hover:text-red-700"
          disabled={disabled || busy}
          onClick={() => setConfirmingWithoutCopy(true)}
          data-testid="reset-execute-without-copy"
        >
          写しを残さずに作り直す
        </Button>
      )}
      <ConfirmDialog
        isOpen={confirmingWithoutCopy}
        onClose={() => setConfirmingWithoutCopy(false)}
        onConfirm={() => void execute(true)}
        title="写しを残さずに作り直す"
        message={`この端末の個人のデータのうち、まだ写していないものは消え、運営にも戻せません。前に写したデータがあれば、それだけを書き戻します${
          hasEncryptedGroup ? `。グループの鍵の写しも残らなければ、${E2EE_MESSAGES.groupKeyLost}` : ""
        }`}
        confirmLabel="写さずに消す"
        confirmVariant="danger"
      />
      <ConfirmDialog
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => void execute(false)}
        title="個人のデータを消して作り直す"
        message={`個人の商品・タグ・リスト・購入履歴をすべて消します。消したデータは、運営にも戻せません。この端末に写したデータがあれば、新しい鍵を準備した後に書き戻します。${
          hasEncryptedGroup
            ? `グループのデータは消えませんが、この端末にグループの鍵の写しがなければ、${E2EE_MESSAGES.groupKeyLost}`
            : "グループのデータは残ります"
        }`}
        confirmLabel="消して作り直す"
        confirmVariant="danger"
      />
      {cancelling && (
        <CancelResetDialog
          userId={userId}
          keySet={keySet}
          api={api}
          onClose={() => setCancelling(false)}
          onError={setError}
        />
      )}
    </div>
  )
}

/** 作り直しの申し込みの入口。again は、写しを残したまま申し込みが期限切れになったとき */
export function ResetRequestOpener({
  disabled,
  again = false,
  onOpen,
}: {
  disabled: boolean
  again?: boolean
  onOpen: () => void
}) {
  const opener = (
    <Button
      variant={again ? "secondary" : "ghost"}
      className={again ? "mt-3 w-full" : "mt-2 w-full text-red-600 hover:bg-red-50 hover:text-red-700"}
      disabled={disabled}
      onClick={onOpen}
      data-testid="reset-open"
    >
      {again ? "もう一度申し込む" : "個人のデータを消して作り直す"}
    </Button>
  )
  if (again) return opener
  return (
    <details className="mt-4 border-t border-gray-100 pt-3">
      <summary
        className="min-h-11 cursor-pointer py-2 text-sm font-semibold text-gray-700"
        data-testid="reset-details"
      >
        パスキーと復旧キーを両方なくしたとき
      </summary>
      <p className="text-sm leading-relaxed text-gray-700">
        個人のデータを消して、新しい鍵で始め直せます。申し込んでから 7
        日後に実行できるようになります。鍵が開いている端末があれば、その端末で申し込むと、手元のデータを新しい鍵で書き戻せます。
      </p>
      {opener}
    </details>
  )
}

/**
 * 作り直しの申し込みの画面。確認の文字を打たせる。
 * 送っている間に写しの状態が変わり、入口の場所も変わるので、入口とは別に置く（断られた理由を出せるように。#381）
 */
export function ResetRequestDialog({
  userId,
  api,
  again,
  onClose,
}: Pick<ResetProps, "userId" | "api"> & { again: boolean; onClose: () => void }) {
  /** 写しを残せなかったので、残さずに申し込むかを選んでもらう */
  const [copyFailed, setCopyFailed] = useState(false)
  /** 申し込む端末の鍵が開いているか（開いていれば、端末のデータを写せる） */
  const vault = useSyncExternalStore(keyVault.subscribe, keyVault.getSnapshot, keyVault.getServerSnapshot)
  const isKeyOpen = vault.open?.userId === userId
  const hasEncryptedGroup = useHasEncryptedGroup(userId)
  /** グループの鍵の写しが残らない（鍵が閉じているか、写しを残せなかった） */
  const losesGroupKeys = hasEncryptedGroup && !again && (!isKeyOpen || copyFailed)
  const [value, setValue] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reauth, setReauth] = useState(false)

  // Enter の押し続けも届かないよう、フォーカスは「やめる」に置く。画面からはみ出すときは、ここで一番下まで送られる。
  // ずれたまま描かないよう、描く前に移す
  const cancelRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (copyFailed) cancelRef.current?.focus()
  }, [copyFailed])

  async function submit(withoutCopy: boolean) {
    if (busy || value.trim() !== E2EE_RESET_CONFIRMATION) return
    setBusy(true)
    setError(null)
    setReauth(false)
    setCopyFailed(false)
    try {
      await requestResetWithCopy(
        userId,
        {
          key: deviceKeys.currentKey(userId),
          withoutCopy,
          request: () => api.requestReset({ confirmation: E2EE_RESET_CONFIRMATION }),
          isRefused: (cause) => serverErrorCode(cause) !== null,
        },
        api
      )
      onClose()
    } catch (cause) {
      if (cause instanceof ResetCopySaveError) setCopyFailed(true)
      if (serverErrorCode(cause) === SESSION_NOT_FRESH) setReauth(true)
      else setError(resetErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <KeyDialog title="作り直しの申し込み" testId="reset-request" onClose={busy ? undefined : onClose} closeLabel="やめる">
      <form
        onSubmit={(event: FormEvent) => {
          event.preventDefault()
          void submit(false)
        }}
        className="flex flex-1 flex-col"
        noValidate
      >
        <StepHeading>個人のデータを消して作り直します</StepHeading>
        <LossWarning>消したデータは、運営にも戻せません</LossWarning>
        <h3 className="mt-4 text-sm font-bold text-gray-900">消えるもの</h3>
        <p className="mt-1 text-sm leading-relaxed text-gray-700">
          個人の商品・タグ・リスト・購入履歴と、今の暗号化の鍵
        </p>
        {losesGroupKeys && (
          <p className="mt-1 text-sm font-medium leading-relaxed text-red-700" data-testid="reset-group-keys">
            {E2EE_MESSAGES.groupKeyLost}
          </p>
        )}
        <h3 className="mt-3 text-sm font-bold text-gray-900">残るもの</h3>
        <p className="mt-1 text-sm leading-relaxed text-gray-700">グループのデータとアカウント</p>
        <h3 className="mt-3 text-sm font-bold text-gray-900">この端末のデータ</h3>
        <p className="mt-1 text-sm leading-relaxed text-gray-700" data-testid="reset-copy-plan">
          {again
            ? "前の申し込みのときに写したデータを、作り直した後に新しい鍵で書き戻します"
            : isKeyOpen
              ? "鍵が開いているので、個人のデータをこの端末に写しておき、作り直した後に新しい鍵で書き戻します"
              : "鍵が閉じているので、個人のデータを書き戻せません。鍵が開いている端末があれば、その端末で申し込んでください"}
        </p>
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
          {copyFailed && (
            <Button
              type="button"
              variant="ghost"
              size="lg"
              className="w-full text-red-600 hover:bg-red-50 hover:text-red-700"
              disabled={busy}
              onClick={() => void submit(true)}
              data-testid="reset-submit-without-copy"
            >
              写しを残さずに申し込む
            </Button>
          )}
          {/* 前の「作り直しを申し込む」の場所に置き、連打が「写しを残さずに申し込む」に届かないようにする（#401） */}
          {copyFailed && (
            <Button
              ref={cancelRef}
              type="button"
              variant="ghost"
              size="lg"
              // KeyDialog の下の余白と同じ分。余白まで送らないと、前のボタンの場所に続きのボタンが重なる
              className="w-full scroll-mb-[calc(1.5rem+env(safe-area-inset-bottom))]"
              onClick={onClose}
              data-testid="reset-submit-cancel"
            >
              やめる
            </Button>
          )}
        </StepActions>
      </form>
    </KeyDialog>
  )
}
