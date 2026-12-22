"use client"

import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import { KeyRound } from "lucide-react"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { useAuth } from "@/contexts/AuthContext"
import { useOnlineStatus } from "@/hooks/useOnlineStatus"
import { authClient } from "@/infrastructure/auth/client"
import { safeCallbackPath } from "@/lib/auth/callbackUrl"
import { signInsOnThisPage } from "@/lib/auth/pageSession"
import { supportsConditionalUI, supportsWebAuthn } from "@/lib/auth/webauthnSupport"
import { hasGuestDataToMerge, loadGuestDataForMerge } from "@/lib/db/guestData"
import { isPasskeyEnabled } from "@/lib/featureFlags"
import type { PasskeyPrf } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { signInWithPasskey } from "@/modules/e2ee/infrastructure/webauthnPrf"
import { normalizeEmail } from "@/shared/schemas/email"
import { LOGIN_MESSAGES, otpErrorMessage, passkeyLoginErrorMessage } from "./otpMessages"
import { TurnstileChallenge } from "./TurnstileChallenge"
import { useTurnstile } from "./useTurnstile"

/** 再送信できるまでの秒数（サーバーの再送の間隔と同じ） */
export const RESEND_COOLDOWN_SECONDS = 60
const TURNSTILE_TOKEN_HEADER = "x-turnstile-token"
/** 対話型のチャレンジのトークンを送るときに付ける（サーバーが、どちらの secret で確かめるかを決める。#248） */
const TURNSTILE_WIDGET_HEADER = "x-turnstile-widget"

type Step = { kind: "email" } | { kind: "code"; email: string }

/** ログインの後に取り込むゲストのデータがあるか。確かめられなければ、あるものとして扱う */
async function hasGuestData(userId: string): Promise<boolean> {
  try {
    return hasGuestDataToMerge(await loadGuestDataForMerge(userId))
  } catch {
    return true
  }
}

/** WebAuthn の対応は途中で変わらないので、購読するものはない */
function subscribeNothing(): () => void {
  return () => {}
}

/**
 * メールアドレスとワンタイムコードでのログイン（#61 A3a 4.3）
 *
 * メールアドレス → コードの 2 段階。コードの送信には非表示の Turnstile のトークンを付ける。
 * ログインに成功したら、戻り先（同じオリジンのパスだけ）を読み込み直す（ゲストのデータの取り込みは DataMergeContext が行う）
 *
 * パスキー（#61 A5b。design の D7）: 有効で WebAuthn に対応していれば「パスキーでログイン」を出し、
 * Conditional UI に対応していればメールアドレスの入力欄で候補を出す（自動の要求の失敗では何も出さない）。
 * ログインし直すモード（reauth。設定画面から）でログイン中なら、アドレスを今のユーザーのものに固定し、
 * パスキーは使わない（共有の端末で別のユーザーに切り替わらないように。design の D6）
 */
export function LoginForm({ callbackUrl, reauth = false }: { callbackUrl: string | null; reauth?: boolean }) {
  const online = useOnlineStatus()
  const router = useRouter()
  const { user, status, sessionKnown, refresh } = useAuth()
  // ログインし直すモードでは、ログインの状態が分かるまで（取得のエラーを含む）アドレスを固定できないので、送信もさせない（#266）
  const reauthUnknown = reauth && !sessionKnown
  // ログインし直すモードでは、ログインしていないと分かるまでパスキーを出さない
  const reauthLocked = reauth && (status !== "unauthenticated" || !sessionKnown)
  const fixedEmail = reauth && status === "authenticated" && user?.email ? user.email : null
  const passkeyEnabled = isPasskeyEnabled() && !reauthLocked
  // サーバーの描画と食い違わないよう、サーバーでは false（出さない）にする
  const webauthn = useSyncExternalStore(subscribeNothing, supportsWebAuthn, () => false)
  const passkeyAvailable = passkeyEnabled && webauthn
  /** 候補の要求を始めた回。ボタンでの認証が終わったら回を進めて、要求を始め直す（#266） */
  const autoFillStartedRound = useRef(-1)
  const [autoFillRound, setAutoFillRound] = useState(0)
  const { containerRef, getToken } = useTurnstile()
  const [step, setStep] = useState<Step>({ kind: "email" })
  const [email, setEmail] = useState("")
  const [otp, setOtp] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [cooldown, setCooldown] = useState(0)
  /** 対話型のチャレンジが要るアドレス（#61 A3b）。確認を終えたら、そのトークンでこのアドレスに送り直す */
  const [challengeEmail, setChallengeEmail] = useState<string | null>(null)

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = setTimeout(() => setCooldown((s) => s - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  /**
   * パスキーでログインした後に、戻り先へ移る。
   * PRF の値が返ったら、読み込み直さずに移る（値はメモリだけに置くので、読み込み直すと消え、もう一度パスキーを求めることになる。#299）。
   * 取り込むゲストのデータがあるときは、取り込みの後に画面を読み込み直すので、いつもどおり読み込み直して移る。
   * この画面で前にログイン中だった（セッションが切れた・別の人だった）ときも、前の状態を残さないよう読み込み直す
   */
  async function finishPasskeySignIn(
    { userId, prf }: { userId: string | null; prf: PasskeyPrf | null },
    signInsBefore: number
  ) {
    const path = safeCallbackPath(callbackUrl, window.location.origin)
    const firstSignIn =
      signInsBefore === 0 && signInsOnThisPage().length <= 1 && signInsOnThisPage().every((id) => id === userId)
    if (prf && userId !== null && firstSignIn && !(await hasGuestData(userId))) {
      try {
        keyVault.addPendingPrf(prf)
        await refresh()
        router.replace(path)
        return
      } catch {
        keyVault.clearPendingPrfs()
      }
    }
    prf?.output.fill(0)
    window.location.assign(path)
  }
  const finishRef = useRef(finishPasskeySignIn)
  useEffect(() => {
    finishRef.current = finishPasskeySignIn
  })

  // Conditional UI: マウントの後に 1 回だけ、メールアドレスの入力欄の候補の要求を始める。
  // 「パスキーでログイン」は進んでいる要求を中止するので、ボタンでの認証が終わったら（autoFillRound が進んだら）始め直す
  useEffect(() => {
    if (!passkeyAvailable || autoFillStartedRound.current === autoFillRound) return
    autoFillStartedRound.current = autoFillRound
    void (async () => {
      if (!(await supportsConditionalUI())) return
      const signInsBefore = signInsOnThisPage().length
      const result = await signInWithPasskey({ autoFill: true })
      if (result.error) {
        // 候補から選んだパスキーがサーバーにない（削除済み）ときだけ案内する。
        // 候補を選ばずにメールで進めた・取り消した・ボタンで中止された・429 などは、何も出さない
        if (result.error.code === "PASSKEY_NOT_FOUND") setError(passkeyLoginErrorMessage(result.error))
        return
      }
      await finishRef.current(result, signInsBefore)
    })().catch(() => {})
  }, [passkeyAvailable, autoFillRound])

  async function handlePasskeySignIn() {
    setBusy(true)
    setError(null)
    try {
      // 進んでいる自動の候補の要求は、@simplewebauthn/browser が中止してから始める
      const signInsBefore = signInsOnThisPage().length
      const result = await signInWithPasskey()
      if (result.error) {
        setError(passkeyLoginErrorMessage(result.error))
        setAutoFillRound((r) => r + 1)
        return
      }
      await finishPasskeySignIn(result, signInsBefore)
    } catch {
      setError(LOGIN_MESSAGES.passkeyCancelled)
      setAutoFillRound((r) => r + 1)
    } finally {
      setBusy(false)
    }
  }

  /** challengeToken があれば（対話型のチャレンジを終えた）そのトークンで、なければ非表示のウィジェットのトークンで送る */
  async function sendCode(target: string, challengeToken?: string) {
    setBusy(true)
    setError(null)
    try {
      const token = challengeToken ?? (await getToken())
      setChallengeEmail(null)
      const { error: sendError } = await authClient.emailOtp.sendVerificationOtp(
        { email: target, type: "sign-in" },
        {
          headers: {
            [TURNSTILE_TOKEN_HEADER]: token ?? "",
            ...(challengeToken ? { [TURNSTILE_WIDGET_HEADER]: "challenge" } : {}),
          },
        }
      )
      if (sendError) {
        if (sendError.code === "TURNSTILE_CHALLENGE_REQUIRED" && challengeToken) {
          // チャレンジを通したトークンでも断られた: ウィジェットを出し直すと送信が続くので、読み込み直しを案内する
          setError(LOGIN_MESSAGES.botCheckFailed)
          return
        }
        if (sendError.code === "TURNSTILE_CHALLENGE_REQUIRED") setChallengeEmail(target)
        setError(otpErrorMessage(sendError))
        return
      }
      setStep({ kind: "code", email: target })
      setOtp("")
      setCooldown(RESEND_COOLDOWN_SECONDS)
    } catch {
      setError(LOGIN_MESSAGES.unknown)
    } finally {
      setBusy(false)
    }
  }

  async function handleEmailSubmit(event: FormEvent) {
    event.preventDefault()
    if (reauthUnknown) return
    const normalized = normalizeEmail(fixedEmail ?? email)
    if (!normalized) {
      setError(LOGIN_MESSAGES.invalidEmail)
      return
    }
    await sendCode(normalized)
  }

  async function handleCodeSubmit(event: FormEvent) {
    event.preventDefault()
    if (step.kind !== "code") return
    setBusy(true)
    setError(null)
    try {
      const { error: signInError } = await authClient.signIn.emailOtp({ email: step.email, otp: otp.trim() })
      if (signInError) {
        setError(otpErrorMessage(signInError))
        return
      }
      window.location.assign(safeCallbackPath(callbackUrl, window.location.origin))
    } catch {
      setError(LOGIN_MESSAGES.unknown)
    } finally {
      setBusy(false)
    }
  }

  const disabled = !online || busy || reauthUnknown

  return (
    <div className="space-y-4">
      <p className="rounded-lg bg-blue-50 p-3 text-sm text-blue-900" data-testid="login-migration-notice">
        {LOGIN_MESSAGES.migration}
      </p>

      {!online && (
        <p role="alert" className="text-sm font-semibold text-red-600" data-testid="login-offline">
          {LOGIN_MESSAGES.offline}
        </p>
      )}

      {reauth && status !== "loading" && !sessionKnown && (
        <p role="alert" className="text-sm font-semibold text-red-600" data-testid="login-session-unknown">
          {LOGIN_MESSAGES.sessionUnknown}
        </p>
      )}

      {step.kind === "email" && passkeyAvailable && (
        <Button
          type="button"
          variant="secondary"
          size="lg"
          className="w-full"
          disabled={disabled}
          onClick={() => void handlePasskeySignIn()}
          data-testid="passkey-login"
        >
          <KeyRound className="mr-2 h-5 w-5" />
          {LOGIN_MESSAGES.passkeyLogin}
        </Button>
      )}

      {step.kind === "email" ? (
        <form onSubmit={handleEmailSubmit} className="space-y-4" noValidate>
          <Input
            label="メールアドレス"
            name="email"
            type="email"
            inputMode="email"
            autoComplete={passkeyEnabled ? "username webauthn" : "username"}
            value={fixedEmail ?? email}
            readOnly={fixedEmail !== null}
            onChange={(e) => setEmail(e.target.value)}
            data-testid="login-email"
            required
          />
          <Button type="submit" size="lg" className="w-full" disabled={disabled} data-testid="login-send-code">
            コードを送信
          </Button>
        </form>
      ) : (
        <form onSubmit={handleCodeSubmit} className="space-y-4" noValidate>
          <p className="text-sm text-gray-700" data-testid="login-code-sent">
            {step.email} に 6 桁のコードを送信しました
          </p>
          <Input
            label="コード"
            name="otp"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={6}
            value={otp}
            onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))}
            data-testid="login-otp"
            required
          />
          <Button
            type="submit"
            size="lg"
            className="w-full"
            disabled={disabled || otp.length !== 6}
            data-testid="login-submit"
          >
            ログイン
          </Button>
          <div className="flex items-center justify-between text-sm">
            <button
              type="button"
              className="text-blue-600 disabled:text-gray-400"
              disabled={disabled || cooldown > 0}
              onClick={() => void sendCode(step.email)}
              data-testid="login-resend"
            >
              {cooldown > 0 ? `再送信（${cooldown}秒後に有効）` : "再送信"}
            </button>
            <button
              type="button"
              className="text-gray-600"
              onClick={() => {
                setStep({ kind: "email" })
                setError(null)
              }}
              data-testid="login-change-email"
            >
              メールアドレスを変更
            </button>
          </div>
          <p className="text-xs text-gray-500">コードが届かないときは、迷惑メールのフォルダも確認してください</p>
        </form>
      )}

      {error && (
        <p role="alert" className="text-sm font-semibold text-red-600" data-testid="login-error">
          {error}
        </p>
      )}
      {challengeEmail && (
        <div data-testid="login-challenge">
          <TurnstileChallenge
            key={challengeEmail}
            onToken={(token) => void sendCode(challengeEmail, token)}
            onError={() => {
              setChallengeEmail(null)
              setError(LOGIN_MESSAGES.botCheckFailed)
            }}
          />
        </div>
      )}
      <div ref={containerRef} />
    </div>
  )
}
