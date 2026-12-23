"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import { KeyRound } from "lucide-react"
import { KeyDialog } from "@/components/features/e2ee/KeyDialog"
import { E2EE_MESSAGES } from "@/components/features/e2ee/messages"
import { UnlockPanel } from "@/components/features/e2ee/UnlockPanel"
import { useE2eeApi, useKeySet } from "@/components/features/e2ee/useE2eeApi"
import { Button } from "@/components/ui/Button"
import { openIdentity } from "@/modules/e2ee/application/client/groupKeyring"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"

/**
 * グループの暗号化の準備（#300。自分の公開鍵の登録）を、1 回だけ求める。
 * 登録にはアカウントの鍵が要るが、パスキーで開いたまま使い続けている端末には残っていないため。
 * 暗号化を始められないグループ（スイッチが off）と、登録の済んだ利用者には何も出さない
 */
export function GroupEncryptionSetup({
  groupId,
  userId,
  disabled = false,
  onPrepared,
}: {
  /** 開いているグループ。招待されて参加する前なら渡さない（準備がまだなら、いつも出す） */
  groupId?: string
  userId: string
  /** オフラインなど、サーバーに送れないとき */
  disabled?: boolean
  /** この部品から準備を済ませた */
  onPrepared?: () => void
}) {
  const api = useE2eeApi(userId)
  const { data: keySet } = useKeySet(userId)
  const { open } = useSyncExternalStore(keyVault.subscribe, keyVault.getSnapshot, keyVault.getServerSnapshot)
  const dataKey = open?.userId === userId ? open.dataKey : null
  const generation = open?.generation
  /** 準備が要ると確かめたときの鍵（鍵が替わったら確かめ直す） */
  const [neededFor, setNeededFor] = useState<CryptoKey | null>(null)
  const [isOpening, setIsOpening] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    // 準備の画面を開いている間は調べない（登録の途中の状態で「まだ」と決めない）。閉じたら調べ直す
    if (!dataKey || generation === undefined || disabled || isOpening) return
    let cancelled = false
    void (async () => {
      if (groupId !== undefined) {
        const { state, startAllowed } = await api.groupKeys.getState({ groupId })
        if (state === "plain" && !startAllowed) return
      }
      const { identity } = await api.groupKeys.listMyWraps()
      const isReady =
        identity !== null && (await openIdentity({ version: generation, key: dataKey }, userId, identity)) !== null
      if (!cancelled) setNeededFor(isReady ? null : dataKey)
    })().catch(() => {
      // 確かめられなければ、次に開いたときにやり直す
    })
    return () => {
      cancelled = true
    }
  }, [api, groupId, userId, dataKey, generation, disabled, isOpening])

  if (!isOpening && (neededFor === null || neededFor !== dataKey)) return null

  return (
    <section className="rounded-xl bg-white p-4 shadow-sm" data-testid="group-encryption-setup">
      <p className="text-sm leading-relaxed text-gray-700">
        グループのデータを暗号化して共有するには、この端末で 1 回だけ準備が要ります。
      </p>
      {error && (
        <p className="mt-2 text-sm text-red-600" role="alert">
          {error}
        </p>
      )}
      <Button
        variant="secondary"
        className="mt-3 w-full"
        disabled={disabled || !keySet?.ready}
        onClick={() => {
          setError(null)
          setIsOpening(true)
        }}
        data-testid="group-encryption-prepare"
      >
        <KeyRound className="mr-2 h-5 w-5" />
        グループの暗号化の準備をする
      </Button>
      {isOpening && keySet?.ready && (
        <KeyDialog
          title="グループの暗号化の準備"
          testId="group-encryption-dialog"
          onClose={() => setIsOpening(false)}
        >
          <UnlockPanel
            key={keySet.generation}
            userId={userId}
            keySet={keySet}
            api={api}
            heading="鍵を確かめます"
            description="グループの鍵を受け取れるように、暗号化の鍵をもう一度開いてください。"
            onOpened={async ({ accountKey }, _addedPasskeys, identity) => {
              accountKey.fill(0)
              const isPrepared = await identity
              if (!isPrepared) setError(E2EE_MESSAGES.network)
              setNeededFor(null)
              setIsOpening(false)
              if (isPrepared) onPrepared?.()
            }}
          />
        </KeyDialog>
      )}
    </section>
  )
}
