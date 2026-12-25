"use client"

import { useState, useSyncExternalStore, type ReactNode } from "react"
import { Lock } from "lucide-react"
import { Button } from "@/components/ui"
import { KeyDialog } from "@/components/features/e2ee/KeyDialog"
import { KeySetupFlow } from "@/components/features/e2ee/KeySetupFlow"
import { DEVICE_PROTECTION, E2EE_MESSAGES, NOT_PROTECTED, PROTECTED } from "@/components/features/e2ee/messages"
import { RecreateRecoveryFlow } from "@/components/features/e2ee/RecreateRecoveryFlow"
import {
  ResetPendingNotice,
  ResetRequestDialog,
  ResetRequestOpener,
  resetState,
} from "@/components/features/e2ee/ResetSection"
import { ResetCopyChoice } from "@/components/features/e2ee/ResetCopyNotice"
import { UnlockPanel } from "@/components/features/e2ee/UnlockPanel"
import { useResetCopy, useRetiredData } from "@/components/features/e2ee/useResetCopy"
import { useE2eeApi, useKeySet, type KeySet } from "@/components/features/e2ee/useE2eeApi"
import { OnlineOnlyHint } from "@/components/features/sync/OnlineOnlyHint"
import { useAuth } from "@/contexts/AuthContext"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"
import { authClient } from "@/infrastructure/auth/client"
import { openablePasskeys, passkeyWrapOf } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { ensurePasskeyWrap } from "@/modules/e2ee/application/client/passkeyWraps"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { evaluatePrf } from "@/modules/e2ee/infrastructure/webauthnPrf"

const HINT_ID = "encryption-online-only-hint"

type Flow =
  | { kind: "setup" }
  | { kind: "unlock"; keySet: KeySet }
  | { kind: "add-passkey"; keySet: KeySet }
  | { kind: "recreate"; keySet: KeySet }
  | { kind: "request-reset"; again: boolean }

/**
 * 設定画面の「暗号化」の欄（#299 の段階 2。ログイン中だけ）
 * @param protectionNote 「守られるもの」の後に出す例外
 */
export function EncryptionSection({ protectionNote }: { protectionNote?: ReactNode } = {}) {
  const { user, status } = useAuth()
  const { data: keySet, isError } = useKeySet(status === "authenticated" ? (user?.id ?? null) : null)
  if (!user || status !== "authenticated") return null
  return (
    <div className="rounded-xl bg-card p-4 shadow-sm" data-testid="encryption-section">
      <div className="flex items-center gap-2">
        <Lock className="h-5 w-5" style={{ color: "var(--theme-primary)" }} />
        <h2 className="font-semibold text-gray-900">暗号化</h2>
      </div>
      {/* 読み直しに失敗しても、前に読めた値で出し続ける（送り直しの途中の画面と、送る内容を捨てないため） */}
      {keySet !== undefined && (
        <EncryptionContent key={user.id} userId={user.id} keySet={keySet} protectionNote={protectionNote} />
      )}
      {keySet === undefined && isError && (
        <p className="mt-3 text-sm text-gray-500">暗号化の状態を読み込めませんでした</p>
      )}
    </div>
  )
}

function EncryptionContent({
  userId,
  keySet,
  protectionNote,
}: {
  userId: string
  keySet: KeySet | null
  protectionNote: ReactNode
}) {
  const api = useE2eeApi(userId)
  const { data: passkeyData } = authClient.useListPasskeys()
  const vault = useSyncExternalStore(keyVault.subscribe, keyVault.getSnapshot, keyVault.getServerSnapshot)
  const onlineOnly = useOnlineOnly()
  const [flow, setFlow] = useState<Flow | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const passkeys = Array.isArray(passkeyData) ? passkeyData : []
  const ready = keySet?.ready ? keySet : null
  const open = vault.open?.userId === userId ? vault.open : null
  // 作り直しの後、端末に残った前のデータが片づくまで、新しい鍵を置かせない
  const retired = useRetiredData(userId, keySet)
  const disabled = onlineOnly.disabled || busy || retired.status !== "done"
  const copy = useResetCopy(userId)
  /** 申し込みが期限切れになったのに、写しが残っている（取り消しなら、申し込みの日付も写しも消える） */
  const copyExpired =
    ready !== null && copy?.phase === "waiting" && ready.resetExecuteAfter !== null && resetState(ready) === "none"
  const hintId = onlineOnly.disabled ? HINT_ID : undefined

  function close(message: string | null = null) {
    keyVault.clearPendingPrfs()
    setFlow(null)
    setNotice(message)
  }

  /** そのパスキーで鍵を開けるようにする。値が返るかを確かめてから、鍵を開いてもらう */
  async function addPasskey(credentialId: string, current: KeySet) {
    if (busy) return
    setNotice(null)
    if (!vault.pendingPrfs.some((prf) => prf.credentialId === credentialId)) {
      setBusy(true)
      const result = await evaluatePrf([credentialId])
      setBusy(false)
      if (result.status !== "ok") {
        setNotice(
          result.status === "cancelled" ? E2EE_MESSAGES.passkeyCancelled : E2EE_MESSAGES.passkeyUnsupported
        )
        return
      }
      keyVault.addPendingPrf(result.prf)
    }
    setFlow({ kind: "add-passkey", keySet: current })
  }

  /** パスキーで開けない端末を、パスキーで開ける端末に替える（置いてあるアカウントの鍵を消し、24 時間の期限を付ける） */
  async function protectWithPasskey(current: KeySet) {
    if (busy) return
    setNotice(null)
    setBusy(true)
    try {
      const startedAt = keyVault.epoch(userId)
      const openable = openablePasskeys(current)
      const result = await evaluatePrf(openable.length > 0 ? openable : passkeys.map((p) => p.credentialID))
      if (result.status !== "ok") {
        setNotice(
          result.status === "cancelled" ? E2EE_MESSAGES.passkeyCancelled : E2EE_MESSAGES.passkeyUnsupported
        )
        return
      }
      const opened = await deviceKeys.openStored(userId)
      const works =
        opened !== null && (await ensurePasskeyWrap(api, { userId, keySet: current, opened, prf: result.prf }))
      if (opened && works) await deviceKeys.hold(userId, opened, "prf", startedAt)
      opened?.accountKey.fill(0)
      result.prf.output.fill(0)
      setNotice(works ? "この端末をパスキーで守るようにしました" : E2EE_MESSAGES.protectFailed)
    } catch {
      setNotice(E2EE_MESSAGES.protectFailed)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <OnlineOnlyHint id={HINT_ID} hint={onlineOnly.hint} className="mt-2" />
      {retired.status === "failed" && (
        <div className="mt-3 rounded-lg bg-amber-50 p-3" data-testid="retire-failed-notice">
          <p className="text-sm leading-relaxed text-gray-800">
            この端末に残ったデータを片づけられませんでした。端末の空き容量を確かめて、もう一度お試しください
          </p>
          <Button size="sm" variant="secondary" className="mt-2" onClick={retired.retry}>
            もう一度試す
          </Button>
        </div>
      )}

      <p className="mt-3 text-sm font-semibold text-gray-900" data-testid="encryption-status">
        {ready ? "暗号化の鍵を準備しました" : "暗号化の鍵は、まだ準備していません"}
      </p>
      <p className="mt-1 text-sm leading-relaxed text-gray-600">
        {!ready ? E2EE_MESSAGES.startsAfterSetup : ready.migratedAt ? E2EE_MESSAGES.migrated : E2EE_MESSAGES.migrating}。
      </p>
      {ready && (
        <p className="mt-1 text-sm text-gray-600" data-testid="encryption-open-state">
          この端末の鍵: {open ? "開いています" : "閉じています"}
        </p>
      )}
      {ready && open && (
        <div className="mt-3 rounded-lg bg-gray-50 p-3" data-testid="encryption-device-protection">
          <h3 className="text-sm font-semibold text-gray-900">この端末で守れる範囲</h3>
          <p className="mt-1 text-sm leading-relaxed text-gray-700">{DEVICE_PROTECTION[open.method]}</p>
          {open.method === "persistent" && passkeys.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              className="mt-2"
              disabled={disabled}
              aria-describedby={hintId}
              onClick={() => void protectWithPasskey(ready)}
              data-testid="encryption-protect"
            >
              パスキーで守る
            </Button>
          )}
        </div>
      )}

      {ready && resetState(ready) !== "none" && (
        <ResetPendingNotice
          userId={userId}
          keySet={ready}
          api={api}
          disabled={disabled}
          onDeviceDataLeft={() => setNotice(E2EE_MESSAGES.deviceDataLeft)}
        />
      )}

      {copy && (
        <div className="mt-3 rounded-lg bg-amber-50 p-3" data-testid="reset-copy">
          <p className="text-sm leading-relaxed text-gray-800">
            {copyExpired
              ? E2EE_MESSAGES.copyExpired
              : copy.phase === "ask"
                ? E2EE_MESSAGES.copyAsk
                : copy.phase === "failed"
                  ? E2EE_MESSAGES.copyFailed(copy.failedCount ?? copy.rowCount)
                  : copy.phase === "restore"
                    ? E2EE_MESSAGES.copyRestoring
                    : E2EE_MESSAGES.copyWaiting(copy.rowCount)}
          </p>
          {copyExpired && (
            <ResetRequestOpener
              disabled={disabled}
              again
              onOpen={() => setFlow({ kind: "request-reset", again: true })}
            />
          )}
          {(copy.phase === "ask" || copy.phase === "failed") && (
            <div className="mt-3 space-y-2">
              <ResetCopyChoice userId={userId} copy={copy} disabled={busy} />
            </div>
          )}
        </div>
      )}

      {ready && passkeys.length > 0 && (
        <>
          <h3 className="mt-4 text-sm font-semibold text-gray-900">パスキーごとの状態</h3>
          <ul className="mt-1 divide-y divide-gray-100">
            {passkeys.map((passkey) => {
              const openable = passkeyWrapOf(ready, passkey.credentialID) !== undefined
              return (
                <li key={passkey.id} className="flex min-h-12 items-center gap-3 py-2" data-testid="encryption-passkey">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-gray-900">{passkey.name ?? "パスキー"}</p>
                    <p className="text-xs text-gray-600">{openable ? "鍵を開ける" : "鍵を開けない"}</p>
                  </div>
                  {!openable && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={disabled}
                      aria-describedby={hintId}
                      onClick={() => void addPasskey(passkey.credentialID, ready)}
                      data-testid="encryption-add-passkey"
                    >
                      開けるようにする
                    </Button>
                  )}
                </li>
              )
            })}
          </ul>
        </>
      )}

      {notice && (
        <p role="status" className="mt-3 text-sm text-gray-700" data-testid="encryption-notice">
          {notice}
        </p>
      )}

      {!ready && (
        <Button
          className="mt-3 w-full"
          disabled={disabled}
          aria-describedby={hintId}
          onClick={() => {
            setNotice(null)
            setFlow({ kind: "setup" })
          }}
          data-testid="encryption-setup"
        >
          暗号化の鍵を準備する
        </Button>
      )}
      {ready && !open && (
        <Button
          variant="secondary"
          className="mt-3 w-full"
          disabled={disabled}
          aria-describedby={hintId}
          onClick={() => {
            setNotice(null)
            setFlow({ kind: "unlock", keySet: ready })
          }}
          data-testid="encryption-unlock"
        >
          鍵を開く
        </Button>
      )}
      {ready && (
        <Button
          variant="ghost"
          className="mt-2 w-full"
          disabled={disabled}
          aria-describedby={hintId}
          onClick={() => {
            setNotice(null)
            setFlow({ kind: "recreate", keySet: ready })
          }}
          data-testid="encryption-recreate-recovery"
        >
          復旧キーを作り直す
        </Button>
      )}

      <details className="mt-3 border-t border-gray-100 pt-3">
        <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold text-gray-700">
          守られるものと、守られないもの
        </summary>
        <p className="text-sm font-bold leading-relaxed text-red-700">{E2EE_MESSAGES.loss}</p>
        <p className="mt-2 text-sm leading-relaxed text-gray-700">{E2EE_MESSAGES.groupLoss}</p>
        <h3 className="mt-3 text-sm font-bold text-gray-900">守られるもの</h3>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed text-gray-700">
          {PROTECTED.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
        {protectionNote}
        <h3 className="mt-3 text-sm font-bold text-gray-900">守られないもの</h3>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed text-gray-700">
          {NOT_PROTECTED.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      </details>

      {ready && resetState(ready) === "none" && !copyExpired && (
        <ResetRequestOpener
          disabled={disabled}
          onOpen={() => setFlow({ kind: "request-reset", again: false })}
        />
      )}
      {flow?.kind === "request-reset" && (
        <ResetRequestDialog userId={userId} api={api} again={flow.again} onClose={() => setFlow(null)} />
      )}

      {flow?.kind === "setup" && (
        <KeySetupFlow
          userId={userId}
          api={api}
          onClose={() => close()}
          onExisting={(existing) => setFlow({ kind: "unlock", keySet: existing })}
        />
      )}
      {(flow?.kind === "unlock" || flow?.kind === "add-passkey") && (
        <KeyDialog title="暗号化の鍵" testId="key-unlock" onClose={() => close()} closeLabel="やめる">
          <UnlockPanel
            userId={userId}
            keySet={flow.keySet}
            api={api}
            description={
              flow.kind === "add-passkey"
                ? "今までのパスキーか復旧キーで開くと、選んだパスキーでも開けるようになります。"
                : undefined
            }
            onOpened={({ accountKey }, addedPasskeys) => {
              accountKey.fill(0)
              if (flow.kind === "unlock") close()
              else {
                close(
                  addedPasskeys
                    ? "このパスキーでも鍵を開けるようになりました"
                    : "このパスキーを追加できませんでした。時間をおいて、もう一度お試しください"
                )
              }
            }}
          />
        </KeyDialog>
      )}
      {flow?.kind === "recreate" && (
        <RecreateRecoveryFlow userId={userId} keySet={flow.keySet} api={api} onClose={() => close()} />
      )}
    </>
  )
}
