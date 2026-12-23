"use client"

import { useRef, useState } from "react"
import dynamic from "next/dynamic"
import { QrCode } from "lucide-react"
import { StepHeading } from "@/components/features/e2ee/KeyDialog"
import { Button } from "@/components/ui"

// QR コードの部品は、開いたときだけ読み込む
const GroupQrCode = dynamic(() => import("./GroupQrCode").then((module) => module.GroupQrCode), { ssr: false })

/**
 * 鍵を持つメンバーが、鍵のないメンバーに渡す方法の案内のシートの中身（#300。design.md の D6）。
 * 閉じたらすぐに外す（QR コードを残さないため）
 */
export function GroupKeyHandover({
  groupId,
  userId,
  isOwner = false,
  isRequired = false,
  disabled = false,
}: {
  groupId: string
  userId: string
  /** 自分がオーナー（QR コードで、メンバーでない人も参加できる） */
  isOwner?: boolean
  /** 鍵を持つ人がほかにいないので、渡すまで抜けられない */
  isRequired?: boolean
  /** オフラインなど、サーバーに送れないとき */
  disabled?: boolean
}) {
  const [isQrOpen, setIsQrOpen] = useState(false)
  const openButton = useRef<HTMLButtonElement>(null)

  if (isQrOpen) {
    return (
      <GroupQrCode
        groupId={groupId}
        userId={userId}
        purpose="rekey"
        isOwner={isOwner}
        onClose={() => {
          setIsQrOpen(false)
          // 押したボタンが戻ってから、フォーカスを戻す
          setTimeout(() => openButton.current?.focus(), 0)
        }}
      />
    )
  }
  return (
    <div className="space-y-6" data-testid="group-key-handover">
      <div>
        <StepHeading>
          {isRequired ? "先に、ほかのメンバーに鍵を渡してください" : "ほかのメンバーに鍵を渡す"}
        </StepHeading>
        {isRequired && (
          <p className="mt-2 text-sm leading-relaxed text-gray-700">
            このグループの鍵を持っている人がほかにいません。このまま進むと、だれもグループのデータを読めなくなります
          </p>
        )}
      </div>
      <section aria-labelledby="handover-request-heading">
        <h3 id="handover-request-heading" className="text-base font-semibold text-gray-900">
          離れている人に渡す
        </h3>
        <p className="mt-1 text-sm leading-relaxed text-gray-600">
          相手にグループの画面で「鍵を渡してもらう」を押してもらうと、この画面の「承認待ち」に出ます。確かめて承認すると渡せます
        </p>
      </section>
      <section aria-labelledby="handover-qr-heading">
        <h3 id="handover-qr-heading" className="text-base font-semibold text-gray-900">
          その場にいる人に渡す
        </h3>
        <p className="mt-1 text-sm leading-relaxed text-gray-600">QR コードを読んでもらうと、すぐ渡せます</p>
        <Button
          ref={openButton}
          variant="secondary"
          className="mt-3 w-full"
          disabled={disabled}
          onClick={() => setIsQrOpen(true)}
          data-testid="handover-qr-open"
        >
          <QrCode className="mr-2 h-5 w-5" aria-hidden="true" />
          QR コードを表示
        </Button>
      </section>
    </div>
  )
}
