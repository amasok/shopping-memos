"use client"

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { usePathname } from "next/navigation"
import { ONBOARDING_PATH } from "@/components/auth/OnboardingGate"
import { useAuth } from "@/contexts/AuthContext"
import { useDataMerge } from "@/contexts/DataMergeContext"
import { settleResetCopyWithin } from "@/infrastructure/sync/resetCopy"
import { keySetCopyOf } from "@/modules/e2ee/application/client/e2eeSession"
import { prepareIdentityInBackground } from "@/modules/e2ee/application/client/identityRegistration"
import { openWithPasskey, passkeyWrapOf, type KeySetWraps } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import type { KeySetCopy } from "@/modules/e2ee/domain/deviceKey"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { KeyDialog, SettingsLink } from "./KeyDialog"
import { KeySetupFlow } from "./KeySetupFlow"
import { E2EE_MESSAGES } from "./messages"
import { ResetCopyDialog, RetireFailedDialog } from "./ResetCopyNotice"
import { ResetAlertDialog, resetState } from "./ResetSection"
import { UnlockPanel } from "./UnlockPanel"
import { useE2eeApi, useKeySet, type KeySet } from "./useE2eeApi"
import { useResetCopy, useRetiredData } from "./useResetCopy"

/** 出さないパス（ログイン・表示名の設定・オフラインのフォールバック・説明の文書） */
const SKIP_PATHS = ["/login", ONBOARDING_PATH, "/~offline", "/privacy", "/terms"]
/** 鍵が開いていなくても使える（ログアウト・鍵の作り直し・退会・ログイン用のアドレスの変更のため） */
const KEYLESS_PATHS = ["/settings", "/settings/delete-account", "/settings/change-email"]

type Flow =
  | { userId: string; kind: "setup" }
  | { userId: string; kind: "unlock"; keySet: KeySetWraps; message: string | null }

/**
 * ログインの後の、鍵の準備と解除（#299）。どちらも終えるまで閉じられない（設定画面だけは使える）
 *
 * - 鍵のない利用者には、鍵の準備を出す
 * - 鍵のある利用者は、ログインで返った PRF の値があればそのまま開く。開けなければ、解除の画面を出す
 * - 起動したら、端末に残した鍵を読み戻す。操作したとき・前に出たときに、24 時間の期限を確かめる（design-local.md）
 * - 鍵が開いた端末に、作り直しの申し込みの知らせと、作り直しの前のデータを書き戻すかの確認を出す（3.7）
 * - ユーザーが替わったら（ログアウトを含む）、メモリの鍵を捨てる
 *
 * canStart は、ほかの案内（パスキーの登録の勧め）が片づいていて、新しく画面を出してよいか。
 * children は、鍵が開いていて、ここで出すものがないときに出す案内
 */
export function EncryptionGate({ canStart = true, children }: { canStart?: boolean; children?: ReactNode }) {
  const { user, status } = useAuth()
  const { isMergeCompleted, isWaitingForKey, error: mergeError } = useDataMerge()
  const pathname = usePathname()
  const api = useE2eeApi(user?.id ?? null)
  const vault = useSyncExternalStore(keyVault.subscribe, keyVault.getSnapshot, keyVault.getServerSnapshot)
  const [flow, setFlow] = useState<Flow | null>(null)
  /** ログインの PRF の値で開けなかった鍵の組と、その案内 */
  const [failed, setFailed] = useState<{ keySet: KeySet; message: string } | null>(null)

  /** この起動で閉じた知らせ（次の起動でまた出す） */
  const [dismissed, setDismissed] = useState<{ copy?: string; request?: string }>({})

  /** オフラインの表示（status が "offline"）でも、前のユーザーのまま */
  const userId = user?.id ?? null
  const usable = userId !== null && user?.name !== "" && !SKIP_PATHS.includes(pathname)
  const ready =
    usable && status === "authenticated" && (isMergeCompleted || isWaitingForKey || mergeError !== null)
  const { data: keySet, isSuccess, isError } = useKeySet(ready ? userId : null)

  const isOpen = vault.open !== null && vault.open.userId === userId
  const hasPending = vault.pendingPrfs.length > 0

  /** 端末に残した鍵を読み戻し終えたユーザーと、そのときの包みの写し */
  const [restored, setRestored] = useState<{ userId: string; copy: KeySetCopy | null } | null>(null)
  const isRestored = restored !== null && restored.userId === userId
  useEffect(() => {
    if (userId === null) return
    let cancelled = false
    void (async () => {
      await deviceKeys.restore(userId, keyVault.epoch(userId))
      const copy = await deviceKeys.readKeySet(userId)
      if (!cancelled) setRestored({ userId, copy })
    })()
    const use = () => void deviceKeys.use(userId)
    const useIfVisible = () => {
      if (document.visibilityState === "visible") use()
    }
    document.addEventListener("pointerdown", use)
    document.addEventListener("keydown", use)
    document.addEventListener("visibilitychange", useIfVisible)
    window.addEventListener("pageshow", use)
    return () => {
      cancelled = true
      document.removeEventListener("pointerdown", use)
      document.removeEventListener("keydown", use)
      document.removeEventListener("visibilitychange", useIfVisible)
      window.removeEventListener("pageshow", use)
      setRestored(null)
      keyVault.clear()
    }
  }, [userId])

  // 作り直しで世代が変わっていたら、前の鍵を捨てる前に、端末に残った前のデータを片づける
  const retired = useRetiredData(userId, isRestored ? keySet : undefined)
  const isRetired = isRestored && retired.status === "done"

  // オフラインでも開けるように、サーバーの包みの写しを端末に置く（鍵を開いて端末の DB ができた後にも、もう一度置く）
  useEffect(() => {
    if (!isRestored || !isRetired || userId === null || !keySet) return
    void deviceKeys.rememberKeySet(userId, keySet.generation, keySet.ready ? keySetCopyOf(keySet) : null)
  }, [isRestored, isRetired, userId, keySet, isOpen])

  // 申し込みが取り消されていれば、待っていた写しを片づける（鍵が閉じていて同期しない端末でも）
  const copy = useResetCopy(userId)
  const maySettle =
    (copy?.phase === "waiting" || copy?.phase === "preparing") &&
    keySet?.generation === copy.generation &&
    keySet.resetExecuteAfter === null
  useEffect(() => {
    if (!maySettle || userId === null) return
    settleResetCopyWithin(userId, api).catch(() => {
      // 確かめられなければ、写しは残る（次に開いたときにやり直す）
    })
  }, [maySettle, userId, api])

  // パスキーのログインで PRF の値が返っていれば、もう一度確かめずに開く
  const shouldTry =
    isRestored && isRetired && ready && isSuccess && !!keySet?.ready && !isOpen && hasPending && failed?.keySet !== keySet
  /** PRF の値で開けるかもしれないので、鍵の組が読めるまで解除の画面を出さない */
  const mayTry = hasPending && status === "authenticated" && keySet === undefined && !isError

  /** 今の鍵の組。サーバーから読めていなければ、端末の写し。準備の前は null */
  const current: KeySetWraps | null = keySet === undefined ? (restored?.copy ?? null) : keySet?.ready ? keySet : null
  useEffect(() => {
    if (!shouldTry || !keySet || userId === null) return
    let cancelled = false
    const startedAt = keyVault.epoch(userId)
    void (async () => {
      let message: string = E2EE_MESSAGES.passkeyNotYet
      for (const prf of keyVault.getSnapshot().pendingPrfs) {
        const opened = await openWithPasskey(userId, keySet, prf)
        if (cancelled) {
          opened?.accountKey.fill(0)
          return
        }
        if (opened) {
          await deviceKeys.hold(userId, opened, "prf", startedAt)
          void prepareIdentityInBackground(api, userId, opened)
          opened.accountKey.fill(0)
          keyVault.clearPendingPrfs()
          return
        }
        if (passkeyWrapOf(keySet, prf.credentialId)) message = E2EE_MESSAGES.passkeyCannotOpen
      }
      setFailed({ keySet, message })
    })().catch(() => {
      if (!cancelled) setFailed({ keySet, message: E2EE_MESSAGES.passkeyCannotOpen })
    })
    return () => {
      cancelled = true
    }
  }, [shouldTry, keySet, userId, api])

  function wantedFlow(): Flow | null {
    if (userId === null || !isRestored || !isRetired || !usable || KEYLESS_PATHS.includes(pathname)) return null
    // オフラインでは、ほかの案内は出ない（片づいたかも決まらない）
    if (!canStart && status !== "offline") return null
    if (current) {
      if (isOpen || shouldTry || mayTry) return null
      const message = failed !== null && failed.keySet === keySet ? failed.message : null
      return { userId, kind: "unlock", keySet: current, message }
    }
    return ready && isSuccess ? { userId, kind: "setup" } : null
  }

  // 準備の画面は、鍵の組の読み直しでは替えない（完了の画面が消えないように）。
  // 解除の画面は、ほかの端末で鍵を作り直して世代が変わったら、新しい鍵の組で出し直す
  const isOutdated =
    flow?.kind === "unlock" &&
    (current !== null ? current.generation !== flow.keySet.generation : keySet !== undefined)
  if (flow !== null && (flow.userId !== userId || KEYLESS_PATHS.includes(pathname) || isOutdated)) setFlow(null)
  else if (flow === null) {
    const wanted = wantedFlow()
    if (wanted) setFlow(wanted)
  }

  if (userId === null) return null

  if (flow === null || flow.userId !== userId) {
    if (!canStart || !ready || KEYLESS_PATHS.includes(pathname)) return null
    if (retired.status === "failed") return <RetireFailedDialog onRetry={retired.retry} />
    // 書き戻すかを聞くのも、申し込みの知らせも、鍵を開いた後に出す
    if (!isOpen || !isRetired) return null
    if (copy?.phase === "ask" || (copy?.phase === "failed" && dismissed.copy !== copy.revision)) {
      return (
        <ResetCopyDialog
          key={copy.revision}
          userId={userId}
          copy={copy}
          onLater={() => setDismissed((d) => ({ ...d, copy: copy.revision }))}
        />
      )
    }
    if (keySet && resetState(keySet) !== "none") {
      const request = String(new Date(keySet.resetExecuteAfter!).getTime())
      if (dismissed.request !== request) {
        return (
          <ResetAlertDialog
            key={request}
            userId={userId}
            keySet={keySet}
            api={api}
            onClose={() => setDismissed((d) => ({ ...d, request }))}
          />
        )
      }
    }
    return children
  }

  if (flow.kind === "setup") {
    return (
      <KeySetupFlow
        userId={flow.userId}
        api={api}
        required
        onClose={() => setFlow(null)}
        onExisting={(existing) => setFlow({ userId: flow.userId, kind: "unlock", keySet: existing, message: null })}
      />
    )
  }

  return (
    <KeyDialog title="暗号化の鍵" testId="key-unlock">
      <UnlockPanel
        // 世代が変わったら、入力の途中や開きかけの鍵を引き継がない
        key={flow.keySet.generation}
        userId={flow.userId}
        // 同じ世代のうちは、復旧キーやパスキーの包みが変わったら新しいほうを使う
        keySet={current?.generation === flow.keySet.generation ? current : flow.keySet}
        api={api}
        description="個人のデータを表示するために、鍵を開いてください。"
        initialMessage={flow.message}
        onOpened={({ accountKey }) => {
          accountKey.fill(0)
          keyVault.clearPendingPrfs()
          setFlow(null)
        }}
      />
      <SettingsLink testId="unlock-to-settings">鍵を開けないとき（設定へ）</SettingsLink>
    </KeyDialog>
  )
}
