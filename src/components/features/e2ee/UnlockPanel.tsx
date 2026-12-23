"use client"

import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react"
import { KeyRound } from "lucide-react"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { authClient } from "@/infrastructure/auth/client"
import { supportsWebAuthn } from "@/lib/auth/webauthnSupport"
import { isPasskeyEnabled } from "@/lib/featureFlags"
import { prepareIdentityInBackground } from "@/modules/e2ee/application/client/identityRegistration"
import {
  openablePasskeys,
  openWithPasskey,
  openWithRecoveryKey,
  type KeySetWraps,
  type OpenedKeys,
} from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { ensurePasskeyWrap } from "@/modules/e2ee/application/client/passkeyWraps"
import { parseRecoveryKey } from "@/modules/e2ee/domain/crypto"
import type { UnlockMethod } from "@/modules/e2ee/domain/deviceKey"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { evaluatePrf } from "@/modules/e2ee/infrastructure/webauthnPrf"
import { ErrorText, StepActions, StepHeading } from "./KeyDialog"
import { E2EE_MESSAGES } from "./messages"
import type { E2eeApi } from "./useE2eeApi"

function subscribeNothing(): () => void {
  return () => {}
}

/** 復旧キーで開き、パスキーで確かめるのを待っている鍵 */
interface Offer {
  opened: OpenedKeys
  startedAt: string
  /** 開けるようにしようとして、まだできていないパスキー */
  missing: readonly string[]
}

export interface UnlockPanelProps {
  userId: string
  /** サーバーの鍵の組か、端末に置いた写し */
  keySet: KeySetWraps
  api: E2eeApi
  heading?: string
  description?: string
  /** 最初に出す案内（ログインに使ったパスキーで開けなかったときなど）。復旧キーの入力から始める */
  initialMessage?: string | null
  /**
   * 開いた後の処理。accountKey は受け取った側が使い終わったら消す。
   * addedPasskeys は、待っていたパスキーを全部、鍵を開けるようにできたか。
   * identity は、裏で進めている公開鍵の登録（#300）ができたか
   */
  onOpened: (opened: OpenedKeys, addedPasskeys: boolean, identity: Promise<boolean>) => void | Promise<void>
}

/**
 * 鍵を開く画面（パスキーか復旧キー）。開いた鍵は、メモリとこの端末に置く（deviceKeys。design-local.md）。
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

  const { open } = useSyncExternalStore(keyVault.subscribe, keyVault.getSnapshot, keyVault.getServerSnapshot)
  const current = open?.userId === userId && open.generation === keySet.generation ? open : null
  /** パスキーで開けない端末が開いているときは、置いてある鍵で続ける（画面を出したときに決め、途中で替えない） */
  const [byStoredKey, setByStoredKey] = useState(current?.method === "persistent")

  // 復旧キーで開いた後に試すパスキー（包みのあるもの、なければログインに使えるもの）
  const { data: passkeyList } = authClient.useListPasskeys()
  const own = isPasskeyEnabled() && Array.isArray(passkeyList) ? passkeyList.map((p) => p.credentialID) : []
  const offerable = passkeys.length > 0 ? passkeys : own
  const prfUnsupported = useRef(false)
  const [offer, setOffer] = useState<Offer | null>(null)
  /** 確かめの途中で画面を閉じたら消す、アカウントの鍵 */
  const held = useRef<OpenedKeys | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      held.current?.accountKey.fill(0)
      held.current = null
    }
  }, [])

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

  /** 開けなかったのは、ほかの端末で鍵や復旧キーを作り直したためかもしれない。読み直すと、出している側が新しい鍵の組に替える */
  function rereadKeySet() {
    void api.getKeySet().catch(() => {})
  }

  async function complete(opened: OpenedKeys, startedAt: string, method: UnlockMethod, addedPasskeys: boolean) {
    held.current = null
    await deviceKeys.hold(userId, opened, method, startedAt)
    await onOpened(opened, addedPasskeys, prepareIdentityInBackground(api, userId, opened))
  }

  /** 開けた後、パスキーで開ける端末か（prf）、そうでないか（persistent）を決めて持つ */
  async function finish(opened: OpenedKeys, startedAt: string, byPasskey: boolean) {
    const prfs = keyVault.takePendingPrfs()
    const missing: string[] = []
    for (const prf of prfs) {
      if (!(await ensurePasskeyWrap(api, { userId, keySet, opened, prf }))) missing.push(prf.credentialId)
      prf.output.fill(0)
    }
    const allAdded = prfs.length > 0 && missing.length === 0
    if (byPasskey || missing.length < prfs.length) await complete(opened, startedAt, "prf", allAdded)
    // もう開いている端末（復旧キーの作り直しなど）は、今の決め方のまま
    else if (current) await complete(opened, startedAt, current.method, allAdded)
    // 送っている間に画面を閉じていたら、選んでもらえないので、開かずに鍵を消す
    else if (!mounted.current) opened.accountKey.fill(0)
    else if (webauthn && !prfUnsupported.current && offerable.length > 0) {
      // 包みを送れなかったときも、知らせずに期限なしで置かず、もう一度確かめるかを選んでもらう
      if (prfs.length > 0) setMessage(E2EE_MESSAGES.network)
      held.current = opened
      setOffer({ opened, startedAt, missing })
    } else await complete(opened, startedAt, "persistent", allAdded)
  }

  /** 復旧キーで開いた後、この端末のパスキーで開けるかを確かめる */
  const acceptOffer = ({ opened, startedAt, missing }: Offer) =>
    guarded(async () => {
      const result = await evaluatePrf([...new Set([...missing, ...offerable])])
      if (result.status !== "ok") {
        setMessage(
          result.status === "cancelled" ? E2EE_MESSAGES.passkeyCancelled : E2EE_MESSAGES.passkeyUnsupported
        )
        return
      }
      // 確かめている間に画面を閉じていたら、鍵はもう消してある
      const closed = held.current !== opened
      held.current = null
      const works = !closed && (await ensurePasskeyWrap(api, { userId, keySet, opened, prf: result.prf }))
      result.prf.output.fill(0)
      // 送っている間に閉じていたときも、開かずに鍵を消す
      if (closed || !mounted.current) {
        opened.accountKey.fill(0)
        return
      }
      if (works) {
        const addedPasskeys = missing.every((id) => id === result.prf.credentialId)
        await complete(opened, startedAt, "prf", addedPasskeys)
      } else {
        held.current = opened
        setMessage(E2EE_MESSAGES.network)
      }
    })

  const openByStoredKey = () =>
    guarded(async () => {
      const startedAt = keyVault.epoch(userId)
      const opened = await deviceKeys.openStored(userId)
      if (opened?.generation === keySet.generation) await finish(opened, startedAt, false)
      else {
        opened?.accountKey.fill(0)
        setByStoredKey(false)
        setRecovery(true)
        setMessage(E2EE_MESSAGES.storedKeyMissing)
      }
    })

  const openByPasskey = () =>
    guarded(async () => {
      const startedAt = keyVault.epoch(userId)
      const result = await evaluatePrf(passkeys)
      if (result.status === "cancelled") {
        setMessage(E2EE_MESSAGES.passkeyCancelled)
        return
      }
      const opened = result.status === "ok" ? await openWithPasskey(userId, keySet, result.prf) : null
      if (opened) {
        if (result.status === "ok") result.prf.output.fill(0)
        await finish(opened, startedAt, true)
        return
      }
      // 値が返ったのに解けないときは、復旧キーで開いた後に包みを作り直す
      if (result.status === "ok") keyVault.addPendingPrf(result.prf)
      else prfUnsupported.current = true
      setRecovery(true)
      setMessage(E2EE_MESSAGES.passkeyCannotOpen)
      rereadKeySet()
    })

  function openByRecoveryKey(event: FormEvent) {
    event.preventDefault()
    void guarded(async () => {
      const startedAt = keyVault.epoch(userId)
      const secret = await parseRecoveryKey(value)
      if (!secret) {
        setMessage(E2EE_MESSAGES.recoveryInvalid)
        return
      }
      const opened = await openWithRecoveryKey(userId, keySet, secret)
      secret.fill(0)
      if (!opened) {
        setMessage(E2EE_MESSAGES.recoveryMismatch)
        rereadKeySet()
        return
      }
      setValue("")
      await finish(opened, startedAt, false)
    })
  }

  if (offer) {
    return (
      <div className="flex flex-1 flex-col" key="offer" data-testid="unlock-offer">
        <StepHeading>パスキーでも開けるようにします</StepHeading>
        <p className="mt-2 text-sm leading-relaxed text-gray-700">
          いつものパスキーで確かめると、次から復旧キーを入力せずに鍵を開けます。パスキーを使わないときは、この端末に鍵を置いたままにします。
        </p>
        {message && <ErrorText>{message}</ErrorText>}
        <StepActions>
          <Button
            size="lg"
            className="w-full"
            disabled={busy}
            onClick={() => void acceptOffer(offer)}
            data-testid="unlock-offer-passkey"
          >
            <KeyRound className="mr-2 h-5 w-5" />
            パスキーで確かめる
          </Button>
          <Button
            variant="ghost"
            size="lg"
            className="w-full"
            disabled={busy}
            onClick={() =>
              void guarded(() => complete(offer.opened, offer.startedAt, "persistent", false))
            }
            data-testid="unlock-offer-skip"
          >
            パスキーを使わずに続ける
          </Button>
        </StepActions>
      </div>
    )
  }

  if (byStoredKey) {
    return (
      <div className="flex flex-1 flex-col" key="stored" data-testid="unlock-panel">
        <StepHeading>{heading}</StepHeading>
        {description && <p className="mt-2 text-sm leading-relaxed text-gray-700">{description}</p>}
        {message && <ErrorText>{message}</ErrorText>}
        <StepActions>
          <Button
            size="lg"
            className="w-full"
            disabled={busy}
            onClick={() => void openByStoredKey()}
            data-testid="unlock-stored"
          >
            この端末の鍵で続ける
          </Button>
        </StepActions>
      </div>
    )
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
