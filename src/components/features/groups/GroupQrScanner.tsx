"use client"

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { StepHeading } from "@/components/features/e2ee/KeyDialog"
import { useE2eeApi } from "@/components/features/e2ee/useE2eeApi"
import { Button } from "@/components/ui"
import { useSync } from "@/contexts/SyncContext"
import { startQrCamera } from "@/lib/qr/qrCamera"
import { IdentityNotReadyError } from "@/modules/e2ee/application/client/groupInvites"
import { openScannedQr, type ScannedGroup } from "@/modules/e2ee/application/client/groupQr"
import { parseQrInvite, type Bytes } from "@/modules/e2ee/domain/crypto"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { AGENT_JOIN_NOTICE } from "./agentMessages"
import { GroupEncryptionSetup } from "./GroupEncryptionSetup"
import { joinErrorMessage } from "./inviteMessages"

type State =
  | { kind: "preparing" }
  /** 自分の公開鍵の登録がまだ */
  | { kind: "notReady" }
  | { kind: "scanning" }
  | { kind: "noCamera" }
  | { kind: "opening" }
  /** isMember は、前からメンバーのグループ（鍵だけを受け取る） */
  | { kind: "confirm"; group: ScannedGroup; isMember: boolean; error: string | null; isJoining: boolean }
  | { kind: "error"; message: string }

/** 参加のために読むか、メンバーのグループの鍵を渡してもらうために読むか */
export type QrPurpose = "join" | "rekey"

const TEXTS: Record<QrPurpose, { noCamera: string; guide: string }> = {
  join: {
    noCamera: "カメラを使えません。オーナーにメールで招待してもらってください",
    guide: "オーナーの画面の QR コードを写してください",
  },
  rekey: {
    noCamera: "カメラを使えません。グループの画面の「鍵を渡してもらう」で申し込んでください",
    guide: "鍵を持っているメンバーの画面の QR コードを写してください",
  },
}

/** グループの QR コードを読んで参加する（#300。design-invite.md の「QR コード」）。閉じたらカメラを止める */
export function GroupQrScanner({
  userId,
  disabled = false,
  purpose = "join",
  onJoined,
  onClose,
}: {
  userId: string
  /** 開いている間にオフラインになった */
  disabled?: boolean
  purpose?: QrPurpose
  /** 参加した（参加している間に閉じていても呼ぶ）。isMember は、前からメンバーで、鍵だけを受け取った */
  onJoined: (groupName: string, isMember: boolean) => unknown
  /** 参加が済んだので、シートを閉じる */
  onClose: () => void
}) {
  const api = useE2eeApi(userId)
  const { sync, groupKeyring } = useSync()
  const [state, setState] = useState<State>({ kind: "preparing" })
  const [scans, setScans] = useState(0)
  const isClosed = useRef(false)
  useEffect(() => {
    isClosed.current = false
    return () => void (isClosed.current = true)
  }, [])
  /** 閉じた後は、何も画面に残さない */
  const show = useCallback((next: State) => {
    if (!isClosed.current) setState(next)
  }, [])

  // カメラを開く前に、参加に要る自分の公開鍵があるかを確かめる
  const isPreparing = state.kind === "preparing"
  useEffect(() => {
    // 鍵束の用意がまだなら、できるまで待つ
    if (!isPreparing || !groupKeyring) return
    let isStale = false
    groupKeyring
      .openOwnIdentity()
      .then(
        (identity): State => ({ kind: identity ? "scanning" : "notReady" }),
        (error: unknown): State => ({ kind: "error", message: joinErrorMessage(error) })
      )
      .then((next) => {
        if (!isStale) setState(next)
      })
    return () => {
      isStale = true
    }
  }, [isPreparing, groupKeyring])

  const open = useCallback(
    async (secret: Bytes) => {
      show({ kind: "opening" })
      try {
        const own = deviceKeys.currentKey(userId)
        const identity = await groupKeyring?.openOwnIdentity()
        if (!own || !identity || !groupKeyring) throw new IdentityNotReadyError()
        const group = await openScannedQr(api.groupInvites, { userId, own, identity }, secret)
        const isMember = groupKeyring.getView().isMember(group.groupId)
        show({ kind: "confirm", group, isMember, error: null, isJoining: false })
      } catch (error) {
        show({ kind: "error", message: joinErrorMessage(error) })
      } finally {
        secret.fill(0)
      }
    },
    [api, groupKeyring, show, userId]
  )

  const join = async (group: ScannedGroup, isMember: boolean) => {
    show({ kind: "confirm", group, isMember, error: null, isJoining: true })
    let failure: unknown = null
    try {
      // 前からメンバーの人には説明を出していないので、印も付けない（#428）
      await group.join({ agentsAcknowledged: group.agentsOn && !isMember })
    } catch (error) {
      failure = error
    }
    // 参加の後に鍵と商品を受け取る。応答が届かなかったときも、参加できていれば鍵が届く
    await sync().catch(() => {})
    if (isClosed.current && failure) return
    if (!failure || groupKeyring?.getView().currentKey(group.groupId)) {
      onJoined(group.name, isMember)
      // 参加している間に閉じて、開き直したシートは閉じない
      if (!isClosed.current) onClose()
      return
    }
    show({ kind: "confirm", group, isMember, error: joinErrorMessage(failure), isJoining: false })
  }

  const rescan = (
    <Button
      className="w-full"
      onClick={() => {
        setScans((n) => n + 1)
        setState({ kind: "preparing" })
      }}
      data-testid="qr-scan-again"
    >
      もう一度読み取る
    </Button>
  )
  // 押したボタンが消えるので、見出しに移す（読み取り直すときも）
  const titled = (body: ReactNode) => (
    <div className="space-y-4">
      <StepHeading key={scans}>QR コードを読み取る</StepHeading>
      {body}
    </div>
  )

  switch (state.kind) {
    case "preparing":
    case "opening":
      return titled(
        <p role="status" className="py-20 text-center text-sm text-gray-500">
          {state.kind === "preparing" ? "準備しています..." : "確かめています..."}
        </p>
      )
    case "notReady":
      return titled(
        <div className="space-y-4" data-testid="qr-scan-not-ready">
          <p className="text-sm text-gray-700">先に、グループの暗号化の準備をしてください</p>
          <GroupEncryptionSetup
            userId={userId}
            disabled={disabled}
            onPrepared={() => setState({ kind: "preparing" })}
          />
        </div>
      )
    case "scanning":
      return titled(<CameraView guide={TEXTS[purpose].guide} onRead={open} onUnavailable={() => show({ kind: "noCamera" })} />)
    case "noCamera":
      return titled(
        <p role="alert" className="py-12 text-center text-base text-gray-900" data-testid="qr-scan-no-camera">
          {TEXTS[purpose].noCamera}
        </p>
      )
    case "error":
      return titled(
        <div className="space-y-6">
          <p role="alert" className="pt-6 text-center text-base text-gray-900" data-testid="qr-scan-error">
            {state.message}
          </p>
          {rescan}
        </div>
      )
    case "confirm":
      return (
        <div className="space-y-6" data-testid="qr-scan-confirm">
          <div className="break-words">
            <StepHeading>
              {state.isMember ? `「${state.group.name}」の鍵を受け取りますか？` : `「${state.group.name}」に参加しますか？`}
            </StepHeading>
          </div>
          {state.group.agentsOn && !state.isMember && (
            <p className="text-sm leading-relaxed text-gray-700" data-testid="qr-join-agents">
              {AGENT_JOIN_NOTICE}
            </p>
          )}
          {state.error && (
            <p role="alert" className="text-sm font-medium text-red-600" data-testid="qr-join-error">
              {state.error}
            </p>
          )}
          <Button
            className="w-full"
            disabled={state.isJoining || disabled}
            onClick={() => void join(state.group, state.isMember)}
            data-testid="qr-join"
          >
            {state.isMember
              ? state.isJoining ? "受け取り中..." : "受け取る"
              : state.isJoining ? "参加中..." : "参加する"}
          </Button>
          {state.error && rescan}
        </div>
      )
  }
}

/** カメラの映像。外したらカメラを止める */
function CameraView({
  guide,
  onRead,
  onUnavailable,
}: {
  guide: string
  onRead: (secret: Bytes) => unknown
  onUnavailable: () => void
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [isOtherCode, setIsOtherCode] = useState(false)
  const handlers = useRef({ onRead, onUnavailable })
  useEffect(() => {
    handlers.current = { onRead, onUnavailable }
  }, [onRead, onUnavailable])

  useEffect(() => {
    if (!video.current) return
    return startQrCamera(video.current, {
      onText(text) {
        // 読んだ文字列は信用しない。このアプリの招待の形のものだけを使う
        const secret = parseQrInvite(text)
        if (!secret) {
          setIsOtherCode(true)
          return false
        }
        void handlers.current.onRead(secret)
        return true
      },
      onUnavailable: () => handlers.current.onUnavailable(),
    })
  }, [])

  return (
    <div className="space-y-3">
      <video
        ref={video}
        muted
        playsInline
        aria-label="カメラの映像"
        className="aspect-square w-full rounded-xl bg-gray-900 object-cover"
        data-testid="qr-scan-video"
      />
      <p role="status" className="text-center text-sm text-gray-600">
        {isOtherCode ? `グループの QR コードではありません。${guide}` : guide}
      </p>
    </div>
  )
}
