"use client"

import { useState, useSyncExternalStore } from "react"
import { KeyRound, Plus, Trash2 } from "lucide-react"
import { Button, ConfirmDialog } from "@/components/ui"
import { authClient } from "@/infrastructure/auth/client"
import { PASSKEY_MESSAGES, passkeyAddErrorMessage } from "@/components/auth/otpMessages"
import { passkeyNameFromUserAgent } from "@/lib/auth/passkey"
import { supportsWebAuthn } from "@/lib/auth/webauthnSupport"
import { isPasskeyEnabled } from "@/lib/featureFlags"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { registerPasskey, signInWithPasskey } from "@/modules/e2ee/infrastructure/webauthnPrf"
import { OnlineOnlyHint } from "@/components/features/sync/OnlineOnlyHint"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"

const PASSKEY_ONLINE_ONLY_HINT_ID = "passkey-online-only-hint"

/**
 * 設定画面のパスキーの欄（#61 A5。change 61-a5-passkey の design の D6）
 *
 * - 一覧（名前と登録日）・追加・削除（確認のダイアログ）。名前は React のテキストとして出す
 * - 追加・削除で SESSION_NOT_FRESH（ログインから 10 分を過ぎた）を受けたら、パスキーがあり端末が対応していれば、
 *   その場でパスキーで本人を確かめてから続ける（サーバーが今のユーザーのパスキーだけを受け付ける）。
 *   パスキーがない・非対応・確認を取り消した・失敗したときは、メールのコードでのログインし直しを案内する
 */

type PendingAction = { kind: "add" } | { kind: "delete"; id: string }
type ApiError = { code?: string } | null | undefined
type Notice = { tone: "status" | "alert"; text: string }

const REAUTH_URL = `/login?${new URLSearchParams({ reauth: "1", callbackUrl: "/settings" }).toString()}`

function formatDate(value: string | Date): string {
  const d = new Date(value)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`
}

/** WebAuthn の対応は途中で変わらないので、購読するものはない */
function subscribeNothing(): () => void {
  return () => {}
}

export function PasskeySection() {
  if (!isPasskeyEnabled()) return null
  return <PasskeySectionContent />
}

function PasskeySectionContent() {
  const { data: passkeys } = authClient.useListPasskeys()
  // サーバーの描画と食い違わないよう、サーバーでは null（判定しない）にする
  const supported = useSyncExternalStore(subscribeNothing, supportsWebAuthn, () => null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [reauthRequired, setReauthRequired] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [verifyFor, setVerifyFor] = useState<PendingAction | null>(null)
  const [busy, setBusy] = useState(false)
  // 追加・削除はサーバーに送る操作なので、ローカルファーストでオフラインのときは押せない（#62 O9 の D6）
  const onlineOnly = useOnlineOnly()
  const hintId = onlineOnly.disabled ? PASSKEY_ONLINE_ONLY_HINT_ID : undefined

  const list = passkeys ?? []

  /** 操作を 1 回行う。SESSION_NOT_FRESH なら、確かめ直せるときは確認のダイアログ、できなければ再ログインの案内 */
  async function run(action: PendingAction, allowVerify: boolean): Promise<void> {
    setNotice(null)
    setReauthRequired(false)
    const result =
      action.kind === "add"
        ? await registerPasskey(passkeyNameFromUserAgent(navigator.userAgent, navigator.maxTouchPoints ?? 0))
        : await authClient.passkey.deletePasskey({ id: action.id })
    const error = result?.error as ApiError
    if (!error) {
      // 「暗号化」の欄で、このパスキーでも鍵を開けるようにするかを聞く（#299）
      if (result && "prf" in result && result.prf) keyVault.addPendingPrf(result.prf)
      if (action.kind === "add") setNotice({ tone: "status", text: PASSKEY_MESSAGES.registered })
      return
    }
    if (error.code === "SESSION_NOT_FRESH") {
      if (allowVerify && list.length > 0 && supportsWebAuthn()) setVerifyFor(action)
      else setReauthRequired(true)
      return
    }
    setNotice({
      tone: "alert",
      text: action.kind === "add" ? passkeyAddErrorMessage(error.code) : "パスキーを削除できませんでした",
    })
  }

  async function guarded(work: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    try {
      await work()
    } finally {
      setBusy(false)
    }
  }

  /** 今のユーザーのパスキーで確かめ、通ったら操作を続ける（もう一度 10 分を過ぎていると返ったら、繰り返さずに案内する） */
  function verifyAndContinue(action: PendingAction) {
    void guarded(async () => {
      const { error, prf } = await signInWithPasskey()
      if (error) {
        setReauthRequired(true)
        return
      }
      if (prf) keyVault.addPendingPrf(prf)
      await run(action, false)
    })
  }

  return (
    <div className="rounded-xl bg-card p-4 shadow-sm" data-testid="passkey-section">
      <div className="flex items-center gap-2">
        <KeyRound className="h-5 w-5" style={{ color: "var(--theme-primary)" }} />
        <h2 className="font-semibold text-gray-900">パスキー</h2>
      </div>

      <OnlineOnlyHint id={PASSKEY_ONLINE_ONLY_HINT_ID} hint={onlineOnly.hint} className="mt-2" />

      {list.length === 0 ? (
        <p className="mt-3 text-sm text-gray-500" data-testid="passkey-empty">
          パスキーはまだ登録されていません
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-gray-100" data-testid="passkey-list">
          {list.map((p) => (
            <li key={p.id} className="flex items-center gap-3 py-2" data-testid="passkey-item">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-gray-900">{p.name ?? "パスキー"}</p>
                <p className="text-xs text-gray-500">{formatDate(p.createdAt)}</p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="text-red-600 hover:bg-red-50 hover:text-red-700"
                data-testid="delete-passkey-button"
                disabled={busy || onlineOnly.disabled}
                aria-describedby={hintId}
                onClick={() => setConfirmDeleteId(p.id)}
              >
                <Trash2 className="mr-1 h-4 w-4" />
                削除
              </Button>
            </li>
          ))}
        </ul>
      )}

      {supported === true && (
        <Button
          variant="secondary"
          className="mt-3 w-full"
          data-testid="add-passkey-button"
          disabled={busy || onlineOnly.disabled}
          aria-describedby={hintId}
          onClick={() => void guarded(() => run({ kind: "add" }, true))}
        >
          <Plus className="mr-2 h-5 w-5" />
          パスキーを追加
        </Button>
      )}
      {supported === false && (
        <p className="mt-3 text-sm text-gray-500" data-testid="passkey-unsupported">
          この端末はパスキーに対応していません
        </p>
      )}

      {notice && (
        <p
          role={notice.tone}
          className={notice.tone === "alert" ? "mt-2 text-sm text-red-600" : "mt-2 text-sm text-gray-700"}
          data-testid="passkey-notice"
        >
          {notice.text}
        </p>
      )}

      {reauthRequired && (
        <div className="mt-3 rounded-lg bg-amber-50 p-3" data-testid="passkey-reauth">
          <p className="text-sm text-gray-800">
            安全のため、もう一度ログインしてください（パスキーの追加と削除は、ログインから 10 分以内だけできます）
          </p>
          <Button
            size="sm"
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
        isOpen={confirmDeleteId !== null}
        onClose={() => setConfirmDeleteId(null)}
        onConfirm={() => {
          const id = confirmDeleteId
          if (id) void guarded(() => run({ kind: "delete", id }, true))
        }}
        title="パスキーを削除"
        message="このパスキーを削除しますか？この端末ではパスキーでログインできなくなります。メールのコードではログインできます"
        confirmLabel="削除する"
        cancelLabel="キャンセル"
        confirmVariant="danger"
      />

      <ConfirmDialog
        isOpen={verifyFor !== null}
        onClose={() => setVerifyFor(null)}
        onConfirm={() => {
          if (verifyFor) verifyAndContinue(verifyFor)
        }}
        title="本人の確認"
        message="安全のため、パスキーで本人の確認をしてください"
        confirmLabel="パスキーで確認"
        cancelLabel="キャンセル"
      />
    </div>
  )
}
