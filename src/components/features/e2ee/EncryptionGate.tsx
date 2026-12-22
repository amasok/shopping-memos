"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { ONBOARDING_PATH } from "@/components/auth/OnboardingGate"
import { useAuth } from "@/contexts/AuthContext"
import { useDataMerge } from "@/contexts/DataMergeContext"
import { isSessionFresh } from "@/lib/auth/passkey"
import { openWithPasskey, passkeyWrapOf, type KeySetWraps } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import type { KeySetCopy } from "@/modules/e2ee/domain/deviceKey"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { KeyDialog } from "./KeyDialog"
import { KeySetupFlow } from "./KeySetupFlow"
import { E2EE_MESSAGES } from "./messages"
import { UnlockPanel } from "./UnlockPanel"
import { useE2eeApi, useKeySet, type KeySet } from "./useE2eeApi"

/** 出さないパス（ログイン・表示名の設定・オフラインのフォールバック・説明の文書） */
const SKIP_PATHS = ["/login", ONBOARDING_PATH, "/~offline", "/privacy", "/terms"]

/** 鍵の準備を「あとで」にした印。sessionStorage に置くので、次の起動ではまた出る */
export function setupLaterKey(userId: string): string {
  return `e2ee-setup-later:${userId}`
}

/** 解除の画面を出し終えたログイン（セッションを作った時刻）。鍵の値は入れない */
export function unlockHandledKey(userId: string): string {
  return `e2ee-unlock-handled:${userId}`
}

function read(storage: () => Storage, key: string): string | null {
  try {
    return storage().getItem(key)
  } catch {
    return null
  }
}

function write(storage: () => Storage, key: string, value: string): void {
  try {
    storage().setItem(key, value)
  } catch {
    // 保存できない端末では、この画面で閉じるだけにする
  }
}

const session = () => window.sessionStorage
const local = () => window.localStorage

type Flow =
  | { userId: string; kind: "setup" }
  /** required は、鍵を開くまで閉じられない（データの暗号化が始まった後） */
  | { userId: string; kind: "unlock"; keySet: KeySetWraps; message: string | null; required: boolean }

/** 端末に置く包みの写し。解除に使わないもの（日時など）は置かない */
function copyOf(keySet: KeySet): KeySetCopy {
  return {
    generation: keySet.generation,
    encryptionStarted: keySet.encryptionStartedAt !== null,
    wraps: keySet.wraps.map(({ id, kind, ref, target, targetVersion, wrapped }) => ({
      id,
      kind,
      ref,
      target,
      targetVersion,
      wrapped,
    })),
  }
}

/**
 * ログインの後の、鍵の準備と解除（#299 の段階 2）
 *
 * - 鍵のない利用者には、起動ごとに 1 回、鍵の準備を出す（この段階では「あとで」にできる）
 * - 鍵のある利用者は、ログインで返った PRF の値があればそのまま開く。開けなければ、ログインの直後に 1 回だけ
 *   解除の画面を出す（まだデータを暗号化していないので、開かなくても使える）
 * - 起動したら、端末に残した鍵を読み戻す。操作したとき・前に出たときに、24 時間の期限を確かめる（design-local.md）
 * - データの暗号化が始まった利用者は、鍵が閉じている間、閉じられない解除の画面を出す（設定画面だけは使える）
 * - ユーザーが替わったら（ログアウトを含む）、メモリの鍵を捨てる
 *
 * canStart は、ほかの案内（パスキーの登録の勧め）が片づいていて、新しく画面を出してよいか
 */
export function EncryptionGate({ canStart = true }: { canStart?: boolean }) {
  const { user, status, sessionCreatedAt } = useAuth()
  const { isMergeCompleted, error: mergeError } = useDataMerge()
  const pathname = usePathname()
  const api = useE2eeApi(user?.id ?? null)
  const vault = useSyncExternalStore(keyVault.subscribe, keyVault.getSnapshot, keyVault.getServerSnapshot)
  const [flow, setFlow] = useState<Flow | null>(null)
  const [closedFor, setClosedFor] = useState<string | null>(null)
  /** ログインの PRF の値で開けなかった鍵の組と、その案内 */
  const [failed, setFailed] = useState<{ keySet: KeySet; message: string } | null>(null)

  /** オフラインの表示（status が "offline"）でも、前のユーザーのまま */
  const userId = user?.id ?? null
  const usable = userId !== null && user?.name !== "" && !SKIP_PATHS.includes(pathname)
  const ready = usable && status === "authenticated" && (isMergeCompleted || mergeError !== null)
  const { data: keySet, isSuccess } = useKeySet(ready ? userId : null)

  const sessionAt = sessionCreatedAt?.getTime() ?? null
  const isOpen = vault.open !== null && vault.open.userId === userId
  const hasPending = vault.pendingPrfs.length > 0

  /** 端末に残した鍵を読み戻し終えたユーザーと、そのときの包みの写し */
  const [restored, setRestored] = useState<{ userId: string; copy: KeySetCopy | null } | null>(null)
  const isRestored = restored !== null && restored.userId === userId
  useEffect(() => {
    if (userId === null) return
    let cancelled = false
    void (async () => {
      await deviceKeys.restore(userId, keyVault.epoch())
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

  // オフラインでも開けるように、サーバーの包みの写しを端末に置く（鍵を開いて端末の DB ができた後にも、もう一度置く）
  useEffect(() => {
    if (!isRestored || userId === null || !keySet) return
    void deviceKeys.rememberKeySet(userId, keySet.generation, keySet.ready ? copyOf(keySet) : null)
  }, [isRestored, userId, keySet, isOpen])

  // パスキーのログインで PRF の値が返っていれば、もう一度確かめずに開く
  const shouldTry =
    isRestored && ready && isSuccess && !!keySet?.ready && !isOpen && hasPending && failed?.keySet !== keySet

  /** 暗号化が始まっているのに鍵が閉じているときの、開くための鍵の組（サーバーから読めていなければ写し） */
  const current = keySet === undefined ? (restored?.copy ?? null) : keySet?.ready ? copyOf(keySet) : null
  const mustOpen = isRestored && usable && !isOpen && !shouldTry && !!current?.encryptionStarted
  useEffect(() => {
    if (!shouldTry || !keySet || userId === null) return
    let cancelled = false
    const startedAt = keyVault.epoch()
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
          opened.accountKey.fill(0)
          keyVault.clearPendingPrfs()
          write(local, unlockHandledKey(userId), String(sessionAt))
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
  }, [shouldTry, keySet, userId, sessionAt])

  function wantedFlow(): Flow | null {
    if (userId === null || !isRestored) return null
    // オフラインでは、ほかの案内は出ない（片づいたかも決まらない）
    if (!canStart && status !== "offline") return null
    if (mustOpen && current) {
      if (pathname === "/settings") return null
      return { userId, kind: "unlock", keySet: current, message: failed?.keySet === keySet ? failed?.message ?? null : null, required: true }
    }
    if (!ready || !isSuccess || closedFor === userId) return null
    if (!keySet?.ready) {
      return read(session, setupLaterKey(userId)) === null ? { userId, kind: "setup" } : null
    }
    // 設定画面では、「暗号化」の欄から開ける
    if (isOpen || shouldTry || pathname === "/settings") return null
    if (sessionCreatedAt === null || !isSessionFresh(sessionCreatedAt)) return null
    if (read(local, unlockHandledKey(userId)) === String(sessionAt)) return null
    return { userId, kind: "unlock", keySet, message: failed?.keySet === keySet ? failed.message : null, required: false }
  }

  // 出し始めた画面は、鍵の組の読み直しでは替えない（準備の完了の画面が、解除に切り替わらないように）
  if (flow !== null && flow.userId !== userId) setFlow(null)
  else if (flow?.kind === "unlock" && flow.required && pathname === "/settings") setFlow(null)
  else if (flow === null) {
    const wanted = wantedFlow()
    if (wanted) setFlow(wanted)
  }

  if (flow === null || flow.userId !== userId) return null

  const closeUnlock = () => {
    keyVault.clearPendingPrfs()
    write(local, unlockHandledKey(flow.userId), String(sessionAt))
    setClosedFor(flow.userId)
    setFlow(null)
  }

  if (flow.kind === "setup") {
    return (
      <KeySetupFlow
        userId={flow.userId}
        api={api}
        onClose={(completed) => {
          if (completed) write(local, unlockHandledKey(flow.userId), String(sessionAt))
          else write(session, setupLaterKey(flow.userId), "1")
          setClosedFor(flow.userId)
          setFlow(null)
        }}
        onExisting={(existing) =>
          setFlow({ userId: flow.userId, kind: "unlock", keySet: existing, message: null, required: false })
        }
      />
    )
  }

  return (
    <KeyDialog
      // 閉じられる画面から切り替わっても、入力の途中を引き継がない
      key={flow.required ? "required" : "optional"}
      title="暗号化の鍵"
      testId="key-unlock"
      onClose={flow.required ? undefined : closeUnlock}
      closeLabel="あとで"
    >
      <UnlockPanel
        userId={flow.userId}
        keySet={flow.keySet}
        api={api}
        description={
          flow.required
            ? "個人のデータを表示するために、鍵を開いてください。"
            : "いま開かなくても、買い物メモはこれまでどおり使えます。あとから、設定の「暗号化」でも開けます。"
        }
        initialMessage={flow.message}
        onOpened={({ accountKey }) => {
          accountKey.fill(0)
          closeUnlock()
        }}
      />
      {flow.required && (
        <Link
          href="/settings"
          className="mt-2 flex min-h-11 items-center justify-center text-sm text-gray-600 underline"
          data-testid="unlock-to-settings"
        >
          鍵を開けないとき（設定へ）
        </Link>
      )}
    </KeyDialog>
  )
}
