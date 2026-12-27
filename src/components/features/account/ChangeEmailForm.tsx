"use client"

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import { OnlineOnlyHint } from "@/components/features/sync/OnlineOnlyHint"
import { Button, ConfirmDialog, Input } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { useExclusive } from "@/hooks/useExclusive"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"
import { authClient } from "@/infrastructure/auth/client"
import { trpc } from "@/infrastructure/trpc/client"
import { SESSION_NOT_FRESH } from "@/lib/auth/passkey"
import { supportsWebAuthn } from "@/lib/auth/webauthnSupport"
import { isPasskeyEnabled } from "@/lib/featureFlags"
import { isTrpcCode } from "@/lib/trpcError"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { signInWithPasskey } from "@/modules/e2ee/infrastructure/webauthnPrf"
import { normalizeEmail } from "@/shared/schemas/email"
import { EMAIL_CHANGE_ERRORS } from "@/shared/schemas/emailChange"
import { EMAIL_CHANGE_MESSAGES, emailChangedText, emailChangeErrorCode, emailChangeErrorMessage, emailChangeSentText } from "./messages"

const REAUTH_URL = `/login?${new URLSearchParams({ reauth: "1", callbackUrl: "/settings/change-email" }).toString()}`
const HINT_ID = "change-email-online-only-hint"
const ERROR_ID = "change-email-error"
const SENT_ID = "change-email-sent"

/** 再送信できるまでの時間（サーバーの再送の間隔と同じ） */
export const RESEND_COOLDOWN_MS = 60_000

type Step = { kind: "email" } | { kind: "code"; email: string } | { kind: "done"; email: string }

/**
 * 再送信できるまでの残りの秒数。メールのアプリに移る間はタイマーが止まるので、数えずに時刻から求める
 */
function useCooldown() {
  const [until, setUntil] = useState(0)
  const [now, setNow] = useState(0)
  useEffect(() => {
    if (until <= now) return
    const timer = setTimeout(() => setNow(Date.now()), 1000)
    return () => clearTimeout(timer)
  }, [until, now])
  const start = useCallback(() => {
    const startedAt = Date.now()
    setNow(startedAt)
    setUntil(startedAt + RESEND_COOLDOWN_MS)
  }, [])
  const clear = useCallback(() => setUntil(0), [])
  return { seconds: Math.max(0, Math.ceil((until - now) / 1000)), start, clear }
}

/** この端末で、パスキーで確かめ直せそうか。一覧を読めなければ、試せるようにする（パスキーだけが頼りの人を止めない） */
async function canVerifyWithPasskey(): Promise<boolean> {
  if (!isPasskeyEnabled() || !supportsWebAuthn()) return false
  try {
    const { data } = await authClient.passkey.listUserPasskeys()
    return data?.length !== 0
  } catch {
    return true
  }
}

/**
 * ログイン用のメールアドレスの変更（#462 の design D8）。新しいアドレス → コード → 完了。
 * アドレスとコードはこの部品の state だけに置き、URL・保存領域・ログに出さない。
 * 利用者が替わったら作り直すよう、key に userId を渡して使う
 */
export function ChangeEmailForm({ userId, currentEmail }: { userId: string; currentEmail: string }) {
  const { refresh } = useAuth()
  const { client } = trpc.useUtils()
  const router = useRouter()
  const onlineOnly = useOnlineOnly()
  const { run, isRunning } = useExclusive()
  const cooldown = useCooldown()

  const [step, setStep] = useState<Step>({ kind: "email" })
  const [email, setEmail] = useState("")
  const [code, setCode] = useState("")
  const [error, setError] = useState<string | null>(null)
  /** 入れた値がまちがっているエラーか（通信の失敗や上限ではなく） */
  const [isInvalid, setIsInvalid] = useState(false)
  const [reauth, setReauth] = useState(false)
  /** パスキーで確かめてから、コードを送るアドレス */
  const [verifyFor, setVerifyFor] = useState<string | null>(null)
  /** 最後に、コードを入れて変えようとしたアドレス */
  const [submittedEmail, setSubmittedEmail] = useState<string | null>(null)
  /** 最後にコードを送ったアドレス（応答が届かず、送れたかもしれないものを含む） */
  const issuedTo = useRef<string | null>(null)

  // 応答が届かなくても、取り直したセッションが新しいアドレスになっていれば、変わっている
  const changedTo =
    step.kind === "done" ? step.email : submittedEmail !== null && submittedEmail === currentEmail ? submittedEmail : null

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // 場面が替わったら、次に見るところに移す（最初に開いたときは移さない）
  const emailInput = useRef<HTMLInputElement>(null)
  const codeInput = useRef<HTMLInputElement>(null)
  const doneText = useRef<HTMLParagraphElement>(null)
  const shouldFocus = useRef(false)
  const isDone = changedTo !== null
  useEffect(() => {
    if (isDone) doneText.current?.focus()
  }, [isDone])
  useEffect(() => {
    if (!shouldFocus.current) return
    shouldFocus.current = false
    ;(codeInput.current ?? emailInput.current)?.focus()
  })

  function clearNotices() {
    setError(null)
    setIsInvalid(false)
    setReauth(false)
  }

  function showCodeStep(target: string) {
    setStep({ kind: "code", email: target })
    setCode("")
    shouldFocus.current = true
  }

  function showEmailStep(message: string | null) {
    setStep({ kind: "email" })
    setCode("")
    clearNotices()
    setError(message)
    shouldFocus.current = true
  }

  /** コードを送る。ログインが古ければ、確かめ直せるときは確認のダイアログ、できなければログインし直す案内を出す */
  async function sendCode(target: string, allowVerify: boolean) {
    clearNotices()
    try {
      await client.emailChange.start.mutate({ expectedUserId: userId, newEmail: target })
      issuedTo.current = target
      cooldown.start()
      showCodeStep(target)
    } catch (cause) {
      const reason = emailChangeErrorCode(cause)
      if (reason === SESSION_NOT_FRESH) {
        if (allowVerify && (await canVerifyWithPasskey())) setVerifyFor(target)
        else setReauth(true)
        return
      }
      if (reason === EMAIL_CHANGE_ERRORS.tooSoon && step.kind === "email" && issuedTo.current === target) {
        // 同じアドレスに送ったコードがまだ使える（前の応答が届かなかった・「アドレスを直す」で戻って、直さなかった）
        if (cooldown.seconds === 0) cooldown.start()
        showCodeStep(target)
        return
      }
      // 応答が届かなかった。前のコードから 1 分たっていれば、このアドレスに送れているかもしれない
      if (reason === null && cooldown.seconds === 0) issuedTo.current = target
      setError(emailChangeErrorMessage(cause, "start"))
      setIsInvalid(reason === EMAIL_CHANGE_ERRORS.same)
      // 画面の利用者かアドレスが古い（ほかのタブや端末で、替わった・変えた・ログアウトした）
      if (reason === EMAIL_CHANGE_ERRORS.same || isTrpcCode(cause, "UNAUTHORIZED")) void refresh()
    }
  }

  async function confirm(target: string) {
    clearNotices()
    setSubmittedEmail(target)
    try {
      await client.emailChange.confirm.mutate({ expectedUserId: userId, newEmail: target, code })
      setStep({ kind: "done", email: target })
      // 画面を離れていても、設定画面などに新しいアドレスを出す
      void refresh()
    } catch (cause) {
      const reason = emailChangeErrorCode(cause)
      const message = emailChangeErrorMessage(cause, "confirm")
      if (reason === EMAIL_CHANGE_ERRORS.inUse) {
        // コードは使い切りで、サーバーの間隔もなくなる
        issuedTo.current = null
        cooldown.clear()
        showEmailStep(message)
        setIsInvalid(true)
        return
      }
      if (reason === EMAIL_CHANGE_ERRORS.invalidCode) {
        setCode("")
        setIsInvalid(true)
        shouldFocus.current = true
      } else {
        // 変わったのに応答が届かなかったかもしれない（その後の送り直しは「使えないコード」になる）
        await refresh()
      }
      setError(message)
    }
  }

  /** 今の利用者のパスキーで確かめ、通ったらコードを送る（もう一度断られたら、繰り返さずに案内する） */
  async function verifyAndSend(target: string) {
    clearNotices()
    const result = await signInWithPasskey().catch(() => null)
    if (!result || result.error) {
      setError(EMAIL_CHANGE_MESSAGES.passkeyFailed)
      setReauth(true)
      return
    }
    if (result.prf) keyVault.addPendingPrf(result.prf)
    // セッションが替わったので、前に送ったコードはもう使えない
    issuedTo.current = null
    // 確かめている間に、画面を離れたか、利用者が替わった
    if (mounted.current) await sendCode(target, false)
  }

  function submitEmail(event: FormEvent) {
    event.preventDefault()
    if (onlineOnly.disabled) return
    const target = normalizeEmail(email)
    if (target === null) {
      clearNotices()
      setError(EMAIL_CHANGE_MESSAGES.invalidEmail)
      setIsInvalid(true)
      emailInput.current?.focus()
      return
    }
    void run(() => sendCode(target, true))
  }

  if (changedTo !== null) {
    return (
      <div className="rounded-xl bg-card p-4 shadow-sm" data-testid="change-email-done">
        <p
          ref={doneText}
          tabIndex={-1}
          className="text-sm leading-relaxed text-gray-800 [overflow-wrap:anywhere] focus:outline-none"
        >
          {emailChangedText(changedTo)}
        </p>
        <Button className="mt-4 w-full" onClick={() => router.push("/settings")} data-testid="change-email-back">
          設定に戻る
        </Button>
      </div>
    )
  }

  const disabled = isRunning || onlineOnly.disabled
  const hintId = onlineOnly.disabled ? HINT_ID : undefined
  const errorId = error ? ERROR_ID : undefined
  // キーボードを開いたままでも見えるよう、入力のすぐ下に出す
  const errorText = error && (
    <p id={ERROR_ID} role="alert" className="mt-2 text-sm font-semibold text-red-600" data-testid={ERROR_ID}>
      {error}
    </p>
  )

  return (
    <div className="space-y-4">
      {step.kind === "email" ? (
        <>
          <div className="space-y-2 text-sm leading-relaxed text-gray-800" data-testid="change-email-about">
            <p>{EMAIL_CHANGE_MESSAGES.about}</p>
            <p>{EMAIL_CHANGE_MESSAGES.oldAddress}</p>
            {isPasskeyEnabled() && <p>{EMAIL_CHANGE_MESSAGES.passkeyFirst}</p>}
          </div>
          <form className="rounded-xl bg-card p-4 shadow-sm" noValidate onSubmit={submitEmail}>
            <p className="mb-4 text-sm text-gray-600 [overflow-wrap:anywhere]" data-testid="change-email-current">
              今のアドレス: {currentEmail}
            </p>
            <Input
              ref={emailInput}
              id="change-email-input"
              label="新しいメールアドレス"
              type="email"
              inputMode="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              aria-invalid={isInvalid || undefined}
              aria-describedby={errorId}
              data-testid="change-email-input"
              required
            />
            {errorText}
            <Button
              type="submit"
              size="lg"
              className="mt-4 w-full"
              disabled={disabled}
              aria-describedby={hintId}
              data-testid="change-email-send"
            >
              コードを送る
            </Button>
          </form>
        </>
      ) : (
        <form
          className="rounded-xl bg-card p-4 shadow-sm"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            if (onlineOnly.disabled || code.length !== 6) return
            void run(() => confirm(step.email))
          }}
        >
          <p id={SENT_ID} className="mb-4 text-sm text-gray-800 [overflow-wrap:anywhere]" data-testid={SENT_ID}>
            {emailChangeSentText(step.email)}
          </p>
          <Input
            ref={codeInput}
            id="change-email-code"
            label="コード"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            value={code}
            onChange={(event) => setCode(event.target.value.normalize("NFKC").replace(/\D/g, "").slice(0, 6))}
            aria-invalid={isInvalid || undefined}
            aria-describedby={errorId ? `${SENT_ID} ${errorId}` : SENT_ID}
            data-testid="change-email-code"
            required
          />
          {errorText}
          <Button
            type="submit"
            size="lg"
            className="mt-4 w-full"
            disabled={disabled || code.length !== 6}
            aria-describedby={hintId}
            data-testid="change-email-confirm"
          >
            変更する
          </Button>
          <p className="mt-3 text-xs text-gray-500">{EMAIL_CHANGE_MESSAGES.notArrived}</p>
          <div className="mt-2 flex flex-wrap justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={disabled || cooldown.seconds > 0}
              onClick={() => void run(() => sendCode(step.email, true))}
              data-testid="change-email-resend"
            >
              {cooldown.seconds > 0 ? `再送信（${cooldown.seconds}秒後に有効）` : "再送信"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={isRunning}
              onClick={() => showEmailStep(null)}
              data-testid="change-email-edit"
            >
              アドレスを直す
            </Button>
          </div>
        </form>
      )}

      <OnlineOnlyHint id={HINT_ID} hint={onlineOnly.hint} />
      {reauth && (
        <div role="alert" className="rounded-lg bg-amber-50 p-3" data-testid="change-email-reauth">
          <p className="text-sm leading-relaxed text-gray-800">{EMAIL_CHANGE_MESSAGES.reauth}</p>
          <Button
            type="button"
            className="mt-2"
            // ログイン画面は読み込み直して開く（ほかのログインの導線と同じ）
            // eslint-disable-next-line @next/next/no-location-assign-relative-destination
            onClick={() => window.location.assign(REAUTH_URL)}
          >
            ログインし直す
          </Button>
        </div>
      )}

      <ConfirmDialog
        isOpen={verifyFor !== null && !onlineOnly.disabled}
        onClose={() => setVerifyFor(null)}
        onConfirm={() => {
          if (verifyFor !== null) void run(() => verifyAndSend(verifyFor))
        }}
        title="本人の確認"
        message="安全のため、パスキーで本人の確認をしてください"
        confirmLabel="パスキーで確認"
        cancelLabel="キャンセル"
      />
    </div>
  )
}
