"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { BottomSheet } from "@/components/ui/BottomSheet"
import { useSync } from "@/contexts/SyncContext"
import { useToast } from "@/contexts/ToastContext"
import type { FailedOperationView } from "@/infrastructure/sync/failedOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"

const EMPTY: FailedOperationView[] = []

/**
 * 送信できなかった変更の一覧（#62 O9 の D8。sync「送信できなかった変更」）。
 * 内容（対象の名前と操作）と理由を出し、1 件ずつ破棄できる。すべて破棄したら閉じる。
 * 名前は React の文字として描く（HTML として入れない）
 */
export function FailedOperationsSheet({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { engine, failedCount, isSyncing, discardFailed } = useSync()
  const { showError } = useToast()
  const [discarding, setDiscarding] = useState<string | null>(null)
  const [operations, setOperations] = useState<FailedOperationView[]>(EMPTY)
  /** 破棄を終えた回数 */
  const [discardCount, setDiscardCount] = useState(0)

  // 暗号化した名前を解く個人の鍵（閉じていれば「（読めない値）」と出る。#299）
  const openKey = useSyncExternalStore(keyVault.subscribe, keyVault.getSnapshot, keyVault.getServerSnapshot).open

  // 開いている間、件数が変わるたびに読み直す（破棄・同期で failed が増減したとき）。鍵が開閉したときも読み直す。
  // 別のタブの破棄と新しい拒否が重なると件数は変わらないので、破棄のあとと、同期の始まりと終わりにも読み直す（#311）
  useEffect(() => {
    if (!engine || !isOpen) return
    let cancelled = false
    engine
      .listFailed(openKey && deviceKeys.currentKey(openKey.userId))
      .then((list) => {
        if (!cancelled) setOperations(list)
      })
      .catch((error) => console.error("Failed operations load failed:", error))
    return () => {
      cancelled = true
    }
  }, [engine, isOpen, failedCount, openKey, isSyncing, discardCount])

  const handleDiscard = async (opId: string) => {
    setDiscarding(opId)
    try {
      await discardFailed(opId)
      setDiscardCount((count) => count + 1)
      if (engine && engine.getState().failedCount === 0) onClose()
    } catch (error) {
      console.error("Discard failed:", error)
      showError("破棄できませんでした")
    } finally {
      setDiscarding(null)
    }
  }

  // 開くボタンはヘッダー（z-10）の中にあり、そこに描くと下のナビや知らせがシートの上に出るので、body の直下に描く
  return createPortal(
    <BottomSheet isOpen={isOpen} onClose={onClose} title={`送信できなかった変更 ${operations.length || failedCount} 件`}>
      <p className="mb-3 text-sm text-gray-600">
        サーバーが受け付けなかった変更です。破棄すると、この端末の内容をサーバーの内容に戻します。
      </p>
      <ul className="divide-y divide-gray-200" data-testid="failed-operations">
        {operations.map((operation) => (
          <li key={operation.opId} className="flex items-center gap-3 py-3" data-testid="failed-operation">
            <div className="min-w-0 flex-1">
              <p className="break-words text-sm font-medium text-gray-900">{operation.label}</p>
              <p className="text-xs text-red-700">{operation.reason}</p>
            </div>
            <button
              type="button"
              onClick={() => void handleDiscard(operation.opId)}
              disabled={discarding !== null}
              className="min-h-11 shrink-0 rounded-lg border border-red-300 px-4 text-sm font-medium text-red-700 hover:bg-red-50 active:bg-red-100 disabled:opacity-50"
            >
              破棄
            </button>
          </li>
        ))}
      </ul>
    </BottomSheet>,
    document.body
  )
}
