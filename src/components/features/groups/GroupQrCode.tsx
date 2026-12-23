"use client"

import { useEffect, useRef, useState } from "react"
import encodeQR from "qr"
import { StepHeading } from "@/components/features/e2ee/KeyDialog"
import { useE2eeApi } from "@/components/features/e2ee/useE2eeApi"
import { Button } from "@/components/ui"
import { useSync } from "@/contexts/SyncContext"
import { createQrInvite } from "@/modules/e2ee/application/client/groupQr"
import { GroupKeyWaitingError } from "@/modules/e2ee/application/client/groupKeyring"
import { QR_INVITE_TTL_MS } from "@/modules/e2ee/domain/groupInvite"
import type { QrPurpose } from "./GroupQrScanner"
import { inviteErrorMessage } from "./inviteMessages"
import { retryWithNewKey } from "./retryWithNewKey"

/** 読み取りに要る、まわりの余白（マスの数） */
const QUIET_ZONE = 4

interface Drawing {
  size: number
  path: string
}

function draw(text: string): Drawing {
  const cells = encodeQR(text, "raw", { border: QUIET_ZONE })
  const path = cells.flatMap((row, y) => row.flatMap((isDark, x) => (isDark ? [`M${x} ${y}h1v1h-1z`] : []))).join("")
  return { size: cells.length, path }
}

type State = { kind: "creating" } | { kind: "shown"; drawing: Drawing } | { kind: "expired" } | { kind: "error"; message: string }

/**
 * グループの招待の QR コード（#300。design-invite.md の「QR コード」）。開いている間だけ使え、閉じると無効にする。
 * QR の秘密は、図にしたら残さない
 */
export function GroupQrCode({
  groupId,
  userId,
  purpose = "join",
  isOwner = false,
  onClose,
}: {
  groupId: string
  userId: string
  /** rekey は、鍵のないメンバーに渡すとき（オーナーでないメンバーの QR では、新しい人は参加できない） */
  purpose?: QrPurpose
  /** 鍵を渡す QR コードでも、オーナーのものなら新しい人が参加できるので、そう知らせる */
  isOwner?: boolean
  onClose: () => void
}) {
  const api = useE2eeApi(userId)
  const { sync, groupKeyring } = useSync()
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<State>({ kind: "creating" })
  // 同期で値が替わっても、QR コードを作り直さない
  const latest = useRef({ api, sync, groupKeyring })
  useEffect(() => {
    latest.current = { api, sync, groupKeyring }
  }, [api, sync, groupKeyring])

  useEffect(() => {
    let isClosed = false
    let qrId: string | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const { groupInvites } = latest.current.api
    const invalidate = (id: string) => {
      // 届かなくても、10 分で使えなくなる
      groupInvites.closeQr({ groupId, qrId: id }).catch(() => {})
    }
    const create = async () => {
      const keyring = latest.current.groupKeyring
      if (!keyring) throw new GroupKeyWaitingError()
      const startedAt = Date.now()
      const { id, text } = await retryWithNewKey(latest.current.sync, () => createQrInvite(keyring, groupInvites, groupId))
      // 作っている間に閉じた
      if (isClosed) return invalidate(id)
      qrId = id
      setState({ kind: "shown", drawing: draw(text) })
      timer = setTimeout(() => setState({ kind: "expired" }), startedAt + QR_INVITE_TTL_MS - Date.now())
    }
    create().catch((error: unknown) => {
      if (!isClosed) setState({ kind: "error", message: inviteErrorMessage(error) })
    })
    return () => {
      isClosed = true
      clearTimeout(timer)
      if (qrId) invalidate(qrId)
    }
  }, [groupId, attempt])

  return (
    <div className="space-y-4 text-center" data-testid="group-qr">
      {/* 押したボタンが消えるので、見出しに移す（作り直すときも） */}
      <StepHeading key={attempt}>{purpose === "rekey" ? "QR コードで鍵を渡す" : "QR コードで招待"}</StepHeading>
      <p role="status" className="sr-only">
        {state.kind === "shown" && "QR コードを表示しました"}
      </p>
      {state.kind === "creating" && (
        <p className="py-20 text-sm text-gray-500">
          QR コードを作っています...
        </p>
      )}
      {state.kind === "shown" && (
        <>
          <svg
            role="img"
            aria-label={purpose === "rekey" ? "鍵を渡すための QR コード" : "グループに参加するための QR コード"}
            viewBox={`0 0 ${state.drawing.size} ${state.drawing.size}`}
            shapeRendering="crispEdges"
            className="mx-auto w-full max-w-64 rounded-lg border border-gray-200 bg-white"
            data-testid="group-qr-code"
          >
            {/* 暗い画面の設定でも読めるように、色は決め打ちにする */}
            <rect width="100%" height="100%" fill="#ffffff" />
            <path d={state.drawing.path} fill="#000000" />
          </svg>
          <p className="text-sm font-semibold text-red-600">まわりの人に見せないでください</p>
          <p className="text-left text-sm text-gray-600">
            {purpose === "rekey"
              ? "鍵を受け取るメンバーに、このグループの画面の「QR コードを読み取る」で読んでもらってください。"
              : "参加する人に、アプリの「グループ管理」→「参加」→「QR コードを読み取る」で読んでもらってください。承認なしですぐ参加できます。"}
            {purpose === "rekey" && isOwner && "メンバーでない人が読むと、承認なしでグループに参加します。"}
            10 分たつか、この画面を閉じると使えなくなります。
          </p>
        </>
      )}
      {state.kind === "expired" && (
        <p role="alert" className="py-12 text-sm text-gray-700" data-testid="group-qr-expired">
          10 分たったので、この QR コードは使えなくなりました
        </p>
      )}
      {state.kind === "error" && (
        <p role="alert" className="py-12 text-sm font-medium text-red-600" data-testid="group-qr-error">
          {state.message}
        </p>
      )}
      <div className="flex gap-2">
        <Button variant="secondary" className="flex-1" onClick={onClose} data-testid="group-qr-close">
          閉じる
        </Button>
        {(state.kind === "expired" || state.kind === "error") && (
          <Button
            className="flex-1"
            onClick={() => {
              setState({ kind: "creating" })
              setAttempt((n) => n + 1)
            }}
            data-testid="group-qr-retry"
          >
            もう一度表示
          </Button>
        )}
      </div>
    </div>
  )
}
