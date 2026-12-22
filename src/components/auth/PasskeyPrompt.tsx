"use client"

import { useEffect, useState } from "react"
import { usePathname } from "next/navigation"
import { KeyRound } from "lucide-react"
import { BottomSheet } from "@/components/ui/BottomSheet"
import { Button } from "@/components/ui/Button"
import { useAuth } from "@/contexts/AuthContext"
import { useDataMerge } from "@/contexts/DataMergeContext"
import { authClient } from "@/infrastructure/auth/client"
import { isSessionFresh, passkeyNameFromUserAgent } from "@/lib/auth/passkey"
import { hasPlatformAuthenticator } from "@/lib/auth/webauthnSupport"
import { isPasskeyEnabled } from "@/lib/featureFlags"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { registerPasskey } from "@/modules/e2ee/infrastructure/webauthnPrf"
import { ONBOARDING_PATH } from "./OnboardingGate"
import { PASSKEY_MESSAGES, passkeyAddErrorMessage } from "./otpMessages"

/** 勧めないパス（ログイン画面・表示名の設定・オフラインのフォールバック） */
const SKIP_PATHS = ["/login", ONBOARDING_PATH, "/~offline"]
/** 登録の完了の知らせを出しておく長さ */
const REGISTERED_NOTICE_MS = 4000

/** 「あとで」を覚える localStorage のキー（端末ごと・ユーザーごと。ログアウトでは消さない） */
export function passkeyPromptDismissedKey(userId: string): string {
  return `passkey-prompt-dismissed:${userId}`
}

function isDismissed(userId: string): boolean {
  try {
    return localStorage.getItem(passkeyPromptDismissedKey(userId)) !== null
  } catch {
    return false
  }
}

/**
 * パスキーの登録を勧めるボトムシート（#61 A5b。change 61-a5-passkey の design の D8）
 *
 * 有効・ログイン中で表示名がある・ゲストのデータの取り込みが片づいている・ログインから 10 分以内・
 * プラットフォームの認証器がある・この端末でそのユーザーが「あとで」を押していない・パスキーが 0 件、のときだけ出す。
 * パスキーの一覧は、ほかの条件がそろってから取りにいく（ゲストや無効なときに API を呼ばない）
 *
 * onSettledChange には、このユーザーに勧めないと決まったか・勧め終わったかを渡す（後に続く案内を重ねないため。#299）
 */
export function PasskeyPrompt({ onSettledChange }: { onSettledChange?: (settled: boolean) => void } = {}) {
  const { user, status, sessionCreatedAt } = useAuth()
  const { isMergeCompleted, isWaitingForKey, error: mergeError } = useDataMerge()
  const pathname = usePathname()
  /** 端末の判定（時刻・あとで・プラットフォームの認証器）を通ったユーザー */
  const [eligibleUserId, setEligibleUserId] = useState<string | null>(null)
  /** 端末の判定が済んだユーザー（通らなかったときも） */
  const [checkedUserId, setCheckedUserId] = useState<string | null>(null)
  /** この画面で閉じた（あとで・閉じる・登録した）ユーザー */
  const [closedUserId, setClosedUserId] = useState<string | null>(null)
  const [registeredNotice, setRegisteredNotice] = useState(false)

  const userId = user?.id ?? null
  // AuthProvider は描画のたびに Date を作り直すので、時刻の数値で比べる
  const sessionCreatedAtMs = sessionCreatedAt?.getTime() ?? null
  const baseReady =
    isPasskeyEnabled() &&
    status === "authenticated" &&
    userId !== null &&
    user?.name !== "" &&
    (isMergeCompleted || isWaitingForKey || mergeError !== null) &&
    !SKIP_PATHS.includes(pathname)

  useEffect(() => {
    if (!baseReady || userId === null) return
    const skip =
      !isSessionFresh(sessionCreatedAtMs === null ? null : new Date(sessionCreatedAtMs)) || isDismissed(userId)
    let cancelled = false
    void (skip ? Promise.resolve(false) : hasPlatformAuthenticator()).then((ok) => {
      if (cancelled) return
      if (ok) setEligibleUserId(userId)
      setCheckedUserId(userId)
    })
    return () => {
      cancelled = true
    }
  }, [baseReady, userId, sessionCreatedAtMs])

  useEffect(() => {
    if (!registeredNotice) return
    const timer = setTimeout(() => setRegisteredNotice(false), REGISTERED_NOTICE_MS)
    return () => clearTimeout(timer)
  }, [registeredNotice])

  const show = baseReady && userId !== null && eligibleUserId === userId && closedUserId !== userId
  const settled = !isPasskeyEnabled() || (baseReady && checkedUserId === userId && !show)

  useEffect(() => {
    onSettledChange?.(settled)
  }, [settled, onSettledChange])

  return (
    <>
      {show && (
        <PasskeyPromptSheet
          userId={userId}
          onClose={() => setClosedUserId(userId)}
          onRegistered={() => {
            setClosedUserId(userId)
            setRegisteredNotice(true)
          }}
        />
      )}
      {registeredNotice && (
        <div
          role="status"
          className="fixed inset-x-4 bottom-[calc(var(--bottom-nav-h)+1rem)] z-50 mx-auto max-w-sm rounded-lg bg-gray-900 px-4 py-3 text-center text-sm text-white shadow-lg"
          data-testid="passkey-prompt-registered"
        >
          {PASSKEY_MESSAGES.registered}
        </div>
      )}
    </>
  )
}

function PasskeyPromptSheet({
  userId,
  onClose,
  onRegistered,
}: {
  userId: string
  onClose: () => void
  onRegistered: () => void
}) {
  const { data: passkeys, isPending, error: listError } = authClient.useListPasskeys()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loaded = !isPending && !listError && Array.isArray(passkeys)
  const isOpen = loaded && passkeys.length === 0

  // 最初に読めた一覧にパスキーがあれば、この画面では勧めない（設定画面で全部消した直後に出さない）
  useEffect(() => {
    if (loaded && passkeys.length > 0) onClose()
  }, [loaded, passkeys, onClose])

  async function register() {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const { error: addError, prf } = await registerPasskey(
        passkeyNameFromUserAgent(navigator.userAgent, navigator.maxTouchPoints ?? 0)
      )
      if (addError) {
        // 10 分を過ぎていたら、ここでは確かめ直せないので、ログインし直して設定画面で追加するよう案内する
        setError(
          addError.code === "SESSION_NOT_FRESH"
            ? PASSKEY_MESSAGES.promptSessionNotFresh
            : passkeyAddErrorMessage(addError.code)
        )
        return
      }
      // 続く鍵の準備か解除で、このパスキーでも開けるようにする（#299）
      if (prf) keyVault.addPendingPrf(prf)
      onRegistered()
    } catch {
      setError(PASSKEY_MESSAGES.addCancelled)
    } finally {
      setBusy(false)
    }
  }

  function later() {
    try {
      localStorage.setItem(passkeyPromptDismissedKey(userId), new Date().toISOString())
    } catch {
      // 保存できない端末では、この画面で閉じるだけにする
    }
    onClose()
  }

  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title="次回からパスキーで簡単にログインできます">
      <div className="space-y-4" data-testid="passkey-prompt">
        <div className="flex items-center gap-3">
          <KeyRound className="h-6 w-6 shrink-0" style={{ color: "var(--theme-primary)" }} />
          <p className="text-sm text-gray-700">Face ID や指紋、画面のロックでログインできます</p>
        </div>
        {error && (
          <p role="alert" className="text-sm font-semibold text-red-600" data-testid="passkey-prompt-error">
            {error}
          </p>
        )}
        <Button
          size="lg"
          className="w-full"
          disabled={busy}
          onClick={() => void register()}
          data-testid="passkey-prompt-register"
        >
          パスキーを登録
        </Button>
        <Button
          variant="ghost"
          size="lg"
          className="w-full"
          disabled={busy}
          onClick={later}
          data-testid="passkey-prompt-later"
        >
          あとで
        </Button>
      </div>
    </BottomSheet>
  )
}
