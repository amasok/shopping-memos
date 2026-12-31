"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Bot } from "lucide-react"
import { useE2eeApi } from "@/components/features/e2ee/useE2eeApi"
import { Button, ConfirmSheet } from "@/components/ui"
import { useSync } from "@/contexts/SyncContext"
import { sendWithGroupAccess } from "@/modules/e2ee/application/client/groupAgents"
import { GroupKeyWaitingError } from "@/modules/e2ee/application/client/groupKeyring"
import { AGENT_CONSENT, AGENT_CONSENT_FORMER_MEMBERS, AGENT_LEAVE_NOTICE } from "./agentMessages"
import { joinRequestsKey } from "./groupQueryKeys"
import { inviteErrorMessage } from "./inviteMessages"
import { retryWithNewKey } from "./retryWithNewKey"

interface GroupAgentsTarget {
  groupId: string
  userId: string
  /** オフラインなど、サーバーに尋ねられないとき */
  disabled?: boolean
}

/** 設定と許可の状態。カードと、抜ける前の知らせで同じものを読む */
function useGroupAgents({ groupId, userId, disabled = false }: GroupAgentsTarget) {
  const api = useE2eeApi(userId)
  return useQuery({
    queryKey: ["groupAgents", userId, groupId],
    queryFn: () => api.groupAgents.get({ groupId }),
    enabled: !disabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
  })
}

/** 確かめてから送る操作 */
type Action = "enable" | "allow" | "disable" | "allowDelete"

const CARD_CLASS = "space-y-3 rounded-xl bg-white p-4 shadow-sm"

const STATE_LABEL = { off: "オフ", waiting: "許可を待っています", usable: "使えます" } as const

const CONFIRM: Record<Action, { title: string; label: string; danger: boolean; body: ReactNode }> = {
  enable: { title: "外部のエージェントに使わせる", label: "オンにする", danger: false, body: <Consent isEnabling /> },
  allow: { title: "外部のエージェントを許可する", label: "許可する", danger: false, body: <Consent /> },
  disable: {
    title: "外部のエージェントを止める",
    label: "オフにする",
    danger: true,
    body: (
      <p className="text-gray-600">
        グループの商品は、だれのエージェントからも使えなくなります。もう一度オンにするときは、全員に許可し直してもらいます。
      </p>
    ),
  },
  allowDelete: {
    title: "商品の削除も許す",
    label: "削除も許す",
    danger: true,
    body: (
      <p className="text-gray-600">
        メンバーのエージェントが、グループの商品を消せるようになります。消した商品は元に戻せません。
      </p>
    ),
  },
}

/**
 * グループの商品を外部のエージェントに使わせる設定と、メンバーの許可（#428 の design D9）。
 * この環境でエージェントを使えないときと、暗号化の済んでいないグループでは何も出さない。
 * ただし、オンのまま残っていれば、オーナーに止める操作だけを出す。
 * 状態を一度も読めていなければ、読めなかったことと、読み直すボタンだけを出す（#455）
 */
export function GroupAgents({
  groupId,
  userId,
  members,
  disabled = false,
}: GroupAgentsTarget & { members: readonly { userId: string; name: string }[] }) {
  const api = useE2eeApi(userId)
  const queryClient = useQueryClient()
  const { sync, groupKeyring } = useSync()
  const { data: view, errorUpdateCount, isFetching, refetch } = useGroupAgents({ groupId, userId, disabled })
  // 閉じる動きの間も文を出すので、閉じても残す
  const [action, setAction] = useState<Action>("enable")
  const [isOpen, setIsOpen] = useState(false)
  const [isStopping, setIsStopping] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // メンバーが増えたり減ったりしたら、使えるかも変わる
  const memberIds = members.map((member) => member.userId).sort().join()
  const seenMembers = useRef(memberIds)
  useEffect(() => {
    if (seenMembers.current === memberIds) return
    seenMembers.current = memberIds
    if (!disabled) void refetch()
  }, [memberIds, disabled, refetch])

  if (!view) {
    // やり直しの間は isError が false に戻るので、失敗した回数で見る
    if (errorUpdateCount === 0) return null
    return <LoadFailed disabled={disabled} isRetrying={isFetching} onRetry={() => void refetch()} />
  }
  const { serverOn, encrypted, isOwner, state, allowedByMe, deleteAllowed, pendingCount, pendingUserIds } = view
  const isOn = state !== "off"
  if (!serverOn || !encrypted) {
    if (!isOn || !isOwner) return null
  }

  const send = async (work: () => Promise<unknown>): Promise<boolean> => {
    setError(null)
    try {
      await work()
      return true
    } catch (failure) {
      setError(inviteErrorMessage(failure))
      return false
    } finally {
      // 応答が届かなかったときも、今の状態を出す。承認すると止まるかの知らせも変わるので、申し込みも読み直す
      await Promise.all([refetch(), queryClient.invalidateQueries({ queryKey: joinRequestsKey(userId, groupId) })])
    }
  }

  const withAccess = (request: Parameters<typeof sendWithGroupAccess<unknown>>[2]) => async () => {
    if (!groupKeyring) throw new GroupKeyWaitingError()
    await retryWithNewKey(sync, () => sendWithGroupAccess(groupKeyring, groupId, request))
  }
  const requests: Record<Action, () => Promise<unknown>> = {
    enable: withAccess((access) => api.groupAgents.enable(access)),
    allow: withAccess((access) => api.groupAgents.allow(access)),
    disable: () => api.groupAgents.disable({ groupId }),
    allowDelete: withAccess((access) => api.groupAgents.setDelete({ ...access, allowed: true })),
  }

  const ask = (next: Action) => {
    setError(null)
    setAction(next)
    setIsOpen(true)
  }
  const confirm = async () => {
    const isDone = await send(requests[action])
    if (isDone) setIsOpen(false)
    return isDone
  }
  const stopDelete = async () => {
    setIsStopping(true)
    await send(() => api.groupAgents.setDelete({ groupId, allowed: false }))
    setIsStopping(false)
  }

  const pendingNames = (pendingUserIds ?? []).map((id) => {
    const name = members.find((member) => member.userId === id)?.name || "（名前なし）"
    return id === userId ? `${name}（あなた）` : name
  })
  const confirmation = CONFIRM[action]
  const canUse = serverOn && encrypted

  return (
    <AgentsSection>
      <div className={CARD_CLASS}>
        <p className="font-semibold text-gray-900" role="status" data-testid="group-agents-state">
          {canUse ? STATE_LABEL[state] : "今は使えませんが、設定はオンのままです"}
        </p>
        {canUse && (
          <>
            <p className="text-sm leading-relaxed text-gray-600">
              メンバーが使う外部のエージェントから、このグループの商品を見たり、足したりできるようにします。使えるのは、メンバーの全員が許可している間だけで、商品はエージェントの会社に渡ります。
            </p>
            {state === "waiting" && (
              <p className="break-words text-sm text-gray-700" data-testid="group-agents-pending">
                {isOwner ? `まだ許可していない人: ${pendingNames.join("、")}` : `あと ${pendingCount} 人の許可を待っています`}
              </p>
            )}
            {isOn && !allowedByMe && (
              <Button className="w-full" disabled={disabled} onClick={() => ask("allow")} data-testid="group-agents-allow">
                許可する
              </Button>
            )}
            {isOn && allowedByMe && !isOwner && (
              <p className="text-sm text-gray-700" data-testid="group-agents-allowed">
                許可しました。止めたいときは、オーナーに頼んでください
              </p>
            )}
            {!isOn && !isOwner && <p className="text-sm text-gray-700">オンにできるのはオーナーだけです</p>}
            {isOn && !isOwner && (
              <p className="text-sm text-gray-700" data-testid="group-agents-delete-state">
                商品の削除: {deleteAllowed ? "オーナーが許しています" : "できません"}
              </p>
            )}
            {isOn && isOwner && (
              <label className="flex min-h-11 cursor-pointer items-center justify-between gap-4">
                <span className="text-sm font-semibold text-gray-900">商品の削除も許す</span>
                <input
                  type="checkbox"
                  role="switch"
                  className="h-6 w-6 shrink-0"
                  style={{ accentColor: "var(--theme-primary)" }}
                  checked={deleteAllowed}
                  disabled={disabled || isStopping}
                  onChange={() => (deleteAllowed ? void stopDelete() : ask("allowDelete"))}
                  data-testid="group-agents-delete"
                />
              </label>
            )}
          </>
        )}
        {error && !isOpen && (
          <p role="alert" className="text-sm font-medium text-red-600" data-testid="group-agents-error">
            {error}
          </p>
        )}
        {isOwner && (
          <Button
            variant={isOn ? "secondary" : "primary"}
            className="w-full"
            disabled={disabled}
            onClick={() => ask(isOn ? "disable" : "enable")}
            data-testid="group-agents-toggle"
          >
            {isOn ? "オフにする" : "オンにする"}
          </Button>
        )}
      </div>
      <ConfirmSheet
        isOpen={isOpen}
        onClose={() => {
          setError(null)
          setIsOpen(false)
        }}
        title={confirmation.title}
        error={{ message: error, testId: "group-agents-confirm-error" }}
        actions={[
          {
            label: confirmation.label,
            busyLabel: "送信中...",
            variant: confirmation.danger ? "danger" : "primary",
            disabled,
            onConfirm: confirm,
            testId: "group-agents-confirm",
          },
        ]}
        testId="group-agents-sheet"
      >
        {confirmation.body}
      </ConfirmSheet>
    </AgentsSection>
  )
}

function AgentsSection({ children }: { children: ReactNode }) {
  return (
    <section aria-label="外部のエージェント" data-testid="group-agents">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-gray-500">
        <Bot className="h-4 w-4" aria-hidden="true" />
        外部のエージェント
      </h2>
      {children}
    </section>
  )
}

/** 状態を読めなかったとき。オンかオフか分からないので、変える操作は出さない */
function LoadFailed({ disabled, isRetrying, onRetry }: { disabled: boolean; isRetrying: boolean; onRetry: () => void }) {
  return (
    <AgentsSection>
      <div className={CARD_CLASS}>
        <p role="alert" className="text-sm leading-relaxed text-gray-700" data-testid="group-agents-load-error">
          外部のエージェントの設定を読み込めませんでした
        </p>
        <Button
          variant="secondary"
          className="w-full"
          disabled={disabled || isRetrying}
          onClick={onRetry}
          data-testid="group-agents-load-retry"
        >
          {isRetrying ? "読み込んでいます" : "もう一度読み込む"}
        </Button>
      </div>
    </AgentsSection>
  )
}

/** オンにする・許可する前に見せる、渡るものとできること */
function Consent({ isEnabling = false }: { isEnabling?: boolean }) {
  const lines = isEnabling ? [...AGENT_CONSENT, AGENT_CONSENT_FORMER_MEMBERS] : AGENT_CONSENT
  return (
    <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed text-gray-700">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  )
}

/** 抜ける・外す前に、書いた商品が残って使われることを知らせる。設定がオフのグループでは何も出さない */
export function GroupAgentsLeaveNotice(target: GroupAgentsTarget) {
  const { data: view } = useGroupAgents(target)
  if (!view || view.state === "off") return null
  return (
    <p className="text-sm text-gray-600" data-testid="group-agents-leave-notice">
      {AGENT_LEAVE_NOTICE}
    </p>
  )
}
