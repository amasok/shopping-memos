"use client"

import { useEffect, useRef, useState } from "react"
import dynamic from "next/dynamic"
import { KeyRound, QrCode } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { useE2eeApi } from "@/components/features/e2ee/useE2eeApi"
import { BottomSheet, Button } from "@/components/ui"
import { useSync } from "@/contexts/SyncContext"
import { useToast } from "@/contexts/ToastContext"
import { requestRekey, withConfirmationNumbers } from "@/modules/e2ee/application/client/groupInvites"
import { GroupKeyWaitingError, isWaitingForKey } from "@/modules/e2ee/application/client/groupKeyring"
import { JOIN_REQUEST_TTL_MS } from "@/modules/e2ee/domain/groupInvite"
import { ConfirmationNumber } from "./ConfirmationNumber"
import { joinErrorMessage } from "./inviteMessages"

// カメラと読み取りの部品は、開いたときだけ読み込む
const GroupQrScanner = dynamic(() => import("./GroupQrScanner").then((module) => module.GroupQrScanner), { ssr: false })

/** 承認を待っている間に、鍵が届いたかを確かめる間隔 */
const WAITING_INTERVAL_MS = 15_000

/** 鍵待ちの知らせの見出しの id（ほかの案内から、ここにフォーカスを移す） */
export const GROUP_KEY_WAITING_ID = "group-key-waiting"

/**
 * この端末にグループの鍵がないときの知らせと、鍵の渡し直しの申し込み（#300。design.md の D6）。
 * 鍵を持っているか、自分の鍵が閉じていれば何も出さない
 */
export function GroupKeyWaiting({
  groupId,
  userId,
  disabled = false,
  onReceived,
}: {
  groupId: string
  userId: string
  /** オフラインなど、サーバーに送れないとき */
  disabled?: boolean
  /** QR コードを読んで鍵を受け取ったか、ほかのグループに参加した */
  onReceived: () => unknown
}) {
  const api = useE2eeApi(userId)
  const { sync, isSyncing, groupKeys, groupKeyring } = useSync()
  const { showToast } = useToast()
  const [isBusy, setIsBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isScanning, setIsScanning] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)

  // 切り替えや入れ替えを知ってから鍵を受け取るまでの、同期の途中では出さない
  const isWaiting = groupKeys ? isWaitingForKey(groupKeys, groupId) : false
  const [isShown, setIsShown] = useState(false)
  if (isWaiting && !isSyncing && !isShown) setIsShown(true)
  if (!isWaiting && isShown) setIsShown(false)

  const { data: request, refetch } = useQuery({
    queryKey: ["groupKeys", "rekey", userId, groupId],
    queryFn: async () => {
      const identity = await groupKeyring?.openOwnIdentity()
      const requestedAt = identity && (await groupKeyring?.rekeyRequestedAt(groupId, identity.publicKey))
      // 期限の切れた申し込みは、ほかのメンバーの画面に出ない
      if (!identity || !requestedAt || Date.now() - requestedAt >= JOIN_REQUEST_TTL_MS) return null
      const [own] = await withConfirmationNumbers([{ userId, publicKey: identity.publicKey }])
      return { confirmation: own.confirmation }
    },
    enabled: isShown && groupKeyring !== undefined && !disabled,
    staleTime: 0,
  })
  const isRequested = Boolean(request)

  const latestSync = useRef(sync)
  useEffect(() => {
    latestSync.current = sync
  }, [sync])
  useEffect(() => {
    if (!isShown || !isRequested || disabled) return
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void latestSync.current()
    }, WAITING_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [isShown, isRequested, disabled])

  const ask = async () => {
    setIsBusy(true)
    setError(null)
    try {
      if (!groupKeyring) throw new GroupKeyWaitingError()
      await requestRekey(groupKeyring, api.groupInvites, groupId)
      await refetch()
      // 押したボタンの形が替わるので、見出しに移す
      heading.current?.focus()
    } catch (failure) {
      setError(joinErrorMessage(failure))
    } finally {
      setIsBusy(false)
    }
  }

  const closeScanner = () => setIsScanning(false)

  return (
    <>
      {isShown && (
        <section
          aria-labelledby={GROUP_KEY_WAITING_ID}
          className="rounded-xl bg-white p-4 shadow-sm"
          data-testid="group-key-waiting"
        >
          <h2
            ref={heading}
            id={GROUP_KEY_WAITING_ID}
            tabIndex={-1}
            className="flex items-center gap-2 text-base font-semibold text-gray-900 focus:outline-none"
          >
            <KeyRound className="h-5 w-5 shrink-0 text-gray-500" aria-hidden="true" />
            このグループの鍵を待っています
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-gray-700">
            鍵が届くまで、この端末ではこのグループのデータを読んだり変えたりできません。鍵を持っているメンバーに渡してもらってください
          </p>
          <div aria-live="polite">
            {isRequested && (
              <div data-testid="rekey-requested">
                <p className="mt-3 text-sm font-semibold text-gray-900">申し込みました。ほかのメンバーの承認を待っています</p>
                {request?.confirmation && (
                  <>
                    <ConfirmationNumber value={request.confirmation} />
                    <p className="mt-1 text-sm text-gray-500">
                      ほかのメンバーの画面にも、同じ番号が出ます。電話などで番号を確かめると、より安全です
                    </p>
                  </>
                )}
              </div>
            )}
          </div>
          {error && (
            <p role="alert" className="mt-3 text-sm font-medium text-red-600" data-testid="rekey-error">
              {error}
            </p>
          )}
          <Button
            variant={isRequested ? "secondary" : "primary"}
            className="mt-3 w-full"
            disabled={disabled || isBusy}
            onClick={() => void ask()}
            data-testid="rekey-request"
          >
            {isBusy ? "送信中..." : isRequested ? "もう一度申し込む" : "鍵を渡してもらう"}
          </Button>
          <Button
            variant="ghost"
            className="mt-2 w-full"
            disabled={disabled}
            onClick={() => setIsScanning(true)}
            data-testid="rekey-scan"
          >
            <QrCode className="mr-2 h-5 w-5" aria-hidden="true" />
            QR コードを読み取る
          </Button>
        </section>
      )}
      <BottomSheet isOpen={isScanning} onClose={closeScanner} title="鍵を受け取る">
        {/* 閉じる動きを待たずに外して、カメラを止める */}
        {isScanning && (
          <GroupQrScanner
            userId={userId}
            disabled={disabled}
            purpose="rekey"
            onClose={closeScanner}
            onJoined={(name, isMember) => {
              showToast({ message: isMember ? `「${name}」の鍵を受け取りました` : `「${name}」に参加しました` })
              void onReceived()
            }}
          />
        )}
      </BottomSheet>
    </>
  )
}
