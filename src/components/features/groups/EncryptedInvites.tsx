"use client"

import { useEffect, useRef, useState } from "react"
import dynamic from "next/dynamic"
import { QrCode } from "lucide-react"
import { Button } from "@/components/ui"
import { EmailInvites } from "./EmailInvites"

// QR コードの部品は、開いたときだけ読み込む
const GroupQrCode = dynamic(() => import("./GroupQrCode").then((module) => module.GroupQrCode), { ssr: false })

/** 暗号化したグループの招待のシートの中身（オーナーだけ）。閉じたらすぐに外す（QR コードを残さないため。#300） */
export function EncryptedInvites({
  groupId,
  userId,
  disabled = false,
  onQrClosed,
}: {
  groupId: string
  userId: string
  /** オフラインなど、サーバーに送れないとき */
  disabled?: boolean
  /** QR コードを閉じた（参加した人がいるかもしれないので、メンバーの一覧を読み直す） */
  onQrClosed: () => unknown
}) {
  const [isQrOpen, setIsQrOpen] = useState(false)
  const openButton = useRef<HTMLButtonElement>(null)
  const closed = useRef(onQrClosed)
  useEffect(() => {
    closed.current = onQrClosed
  }, [onQrClosed])
  useEffect(() => {
    if (!isQrOpen) return
    // 「閉じる」のほか、シートごと閉じたときや、ほかの画面に移ったときも知らせる
    return () => void closed.current()
  }, [isQrOpen])

  if (isQrOpen) {
    return (
      <GroupQrCode
        groupId={groupId}
        userId={userId}
        onClose={() => {
          setIsQrOpen(false)
          // 押したボタンが戻ってから、フォーカスを戻す
          setTimeout(() => openButton.current?.focus(), 0)
        }}
      />
    )
  }
  return (
    <div className="space-y-6">
      <section aria-labelledby="qr-invite-heading">
        <h3 id="qr-invite-heading" className="text-base font-semibold text-gray-900">
          その場にいる人を招待
        </h3>
        <p className="mt-1 text-sm text-gray-500">QR コードを読んでもらうと、すぐ参加できます</p>
        <Button
          ref={openButton}
          variant="secondary"
          className="mt-3 w-full"
          disabled={disabled}
          onClick={() => setIsQrOpen(true)}
          data-testid="group-qr-open"
        >
          <QrCode className="mr-2 h-5 w-5" aria-hidden="true" />
          QR コードを表示
        </Button>
      </section>
      <EmailInvites groupId={groupId} userId={userId} disabled={disabled} />
    </div>
  )
}
