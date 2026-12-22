"use client"

import { useState, useSyncExternalStore, type FormEvent } from "react"
import { KeyRound } from "lucide-react"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { supportsWebAuthn } from "@/lib/auth/webauthnSupport"
import {
  openablePasskeys,
  openWithPasskey,
  openWithRecoveryKey,
  type OpenedKeys,
} from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { ensurePasskeyWrap } from "@/modules/e2ee/application/client/passkeyWraps"
import { parseRecoveryKey } from "@/modules/e2ee/domain/crypto"
import { evaluatePrf } from "@/modules/e2ee/infrastructure/webauthnPrf"
import { ErrorText, StepActions, StepHeading } from "./KeyDialog"
import { E2EE_MESSAGES } from "./messages"
import type { E2eeApi, KeySet } from "./useE2eeApi"

function subscribeNothing(): () => void {
  return () => {}
}

export interface UnlockPanelProps {
  userId: string
  keySet: KeySet
  api: E2eeApi
  heading?: string
  description?: string
  /** 最初に出す案内（ログインに使ったパスキーで開けなかったときなど）。復旧キーの入力から始める */
  initialMessage?: string | null
  /**
   * 開いた後の処理。accountKey は受け取った側が使い終わったら消す。
   * addedPasskeys は、待っていたパスキーを全部、鍵を開けるようにできたか
   */
  onOpened: (opened: OpenedKeys, addedPasskeys: boolean) => void | Promise<void>
}

/**
 * 鍵を開く画面（パスキーか復旧キー）。開いた鍵はメモリ（keyVault）だけに置く。
 * まだ使っていない PRF の値（ログイン・登録で返ったもの、包みが解けなかったもの）があれば、
 * 開いた後に、そのパスキーの包みを作る・作り直す
 */
export function UnlockPanel({
  userId,
  keySet,
  api,
  heading = "暗号化の鍵を開きます",
  description,
  initialMessage = null,
  onOpened,
}: UnlockPanelProps) {
  const webauthn = useSyncExternalStore(subscribeNothing, supportsWebAuthn, () => false)
  const passkeys = openablePasskeys(keySet)
  const canUsePasskey = webauthn && passkeys.length > 0
  const [recovery, setRecovery] = useState(initialMessage !== null)
  const [value, setValue] = useState("")
  const [message, setMessage] = useState<string | null>(initialMessage)
  const [busy, setBusy] = useState(false)
  const showRecovery = recovery || !canUsePasskey

  async function guarded(work: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setMessage(null)
    try {
      await work()
    } catch {
      // エラーの中身は出さない（鍵の値が混ざらないように）
      setMessage(E2EE_MESSAGES.network)
    } finally {
      setBusy(false)
    }
  }

  async function finish(opened: OpenedKeys, startedAt: number) {
    const prfs = keyVault.takePendingPrfs()
    let allAdded = prfs.length > 0
    for (const prf of prfs) {
      if (!(await ensurePasskeyWrap(api, { userId, keySet, opened, prf }))) allAdded = false
      prf.output.fill(0)
    }
    keyVault.setOpen({ userId, generation: opened.generation, dataKey: opened.dataKey }, startedAt)
    await onOpened(opened, allAdded)
  }

  const openByPasskey = () =>
    guarded(async () => {
      const startedAt = keyVault.epoch()
      const result = await evaluatePrf(passkeys)
      if (result.status === "cancelled") {
        setMessage(E2EE_MESSAGES.passkeyCancelled)
        return
      }
      const opened = result.status === "ok" ? await openWithPasskey(userId, keySet, result.prf) : null
      if (opened) {
        if (result.status === "ok") result.prf.output.fill(0)
        await finish(opened, startedAt)
        return
      }
      // 値が返ったのに解けないときは、復旧キーで開いた後に包みを作り直す
      if (result.status === "ok") keyVault.addPendingPrf(result.prf)
      setRecovery(true)
      setMessage(E2EE_MESSAGES.passkeyCannotOpen)
    })

  function openByRecoveryKey(event: FormEvent) {
    event.preventDefault()
    void guarded(async () => {
      const startedAt = keyVault.epoch()
      const secret = await parseRecoveryKey(value)
      if (!secret) {
        setMessage(E2EE_MESSAGES.recoveryInvalid)
        return
      }
      const opened = await openWithRecoveryKey(userId, keySet, secret)
      secret.fill(0)
      if (!opened) {
        setMessage(E2EE_MESSAGES.recoveryMismatch)
        return
      }
      setValue("")
      await finish(opened, startedAt)
    })
  }

  return (
    <div className="flex flex-1 flex-col" data-testid="unlock-panel">
      <StepHeading>{heading}</StepHeading>
      {description && <p className="mt-2 text-sm leading-relaxed text-gray-700">{description}</p>}
      {message && <ErrorText>{message}</ErrorText>}

      {showRecovery ? (
        <form onSubmit={openByRecoveryKey} className="mt-4 flex flex-1 flex-col" noValidate>
          {/* name は付けない（フォームの値として送られないように） */}
          <Input
            id="recovery-key-input"
            label="復旧キー"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            className="font-mono"
            data-testid="recovery-key-input"
          />
          <p className="mt-2 text-sm text-gray-600">鍵を準備したときに控えた、29 文字のキーです</p>
          <StepActions>
            <Button
              type="submit"
              size="lg"
              className="w-full"
              disabled={busy || value.trim() === ""}
              data-testid="unlock-recovery-submit"
            >
              復旧キーで開く
            </Button>
            {canUsePasskey && (
              <Button
                type="button"
                variant="ghost"
                size="lg"
                className="w-full"
                disabled={busy}
                onClick={() => void openByPasskey()}
                data-testid="unlock-passkey"
              >
                パスキーで開く
              </Button>
            )}
          </StepActions>
        </form>
      ) : (
        <StepActions>
          <Button
            size="lg"
            className="w-full"
            disabled={busy}
            onClick={() => void openByPasskey()}
            data-testid="unlock-passkey"
          >
            <KeyRound className="mr-2 h-5 w-5" />
            パスキーで開く
          </Button>
          <Button
            variant="ghost"
            size="lg"
            className="w-full"
            disabled={busy}
            onClick={() => {
              setRecovery(true)
              setMessage(null)
            }}
            data-testid="unlock-use-recovery"
          >
            復旧キーで開く
          </Button>
        </StepActions>
      )}
    </div>
  )
}
