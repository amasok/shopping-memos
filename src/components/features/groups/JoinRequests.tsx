"use client"

import { useEffect, useRef, useState } from "react"
import { UserPlus } from "lucide-react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { E2EE_MESSAGES } from "@/components/features/e2ee/messages"
import { useE2eeApi } from "@/components/features/e2ee/useE2eeApi"
import { Button, ConfirmDialog } from "@/components/ui"
import { useSync } from "@/contexts/SyncContext"
import { useToast } from "@/contexts/ToastContext"
import { serverErrorCode } from "@/lib/trpcError"
import { approveRequest, withConfirmationNumbers } from "@/modules/e2ee/application/client/groupInvites"
import { GroupKeyWaitingError } from "@/modules/e2ee/application/client/groupKeyring"
import { AGENT_APPROVE_NOTICE } from "./agentMessages"
import { ConfirmationNumber } from "./ConfirmationNumber"
import { joinRequestsKey } from "./groupQueryKeys"
import { inviteErrorMessage } from "./inviteMessages"
import { retryWithNewKey } from "./retryWithNewKey"

/**
 * 暗号化したグループの、申し込みの承認（#300）。参加はオーナーだけ（design-invite.md の「メールと承認」）、鍵の渡し直しは
 * 鍵を持つメンバーならだれでも承認できる（design.md の D6）。自分が承認できるものだけを、サーバーが返す
 */
export function JoinRequests({
  groupId,
  userId,
  disabled = false,
  onApproved,
}: {
  groupId: string
  userId: string
  /** オフラインなど、サーバーに送れないとき */
  disabled?: boolean
  /** 承認したか、申し込みがなくなった（メンバーの一覧と、承認待ちの件数を読み直す） */
  onApproved: () => unknown
}) {
  const api = useE2eeApi(userId)
  const queryClient = useQueryClient()
  const { sync, groupKeyring, requestCounts } = useSync()
  const { showToast } = useToast()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const queryKey = joinRequestsKey(userId, groupId)
  const { data, isError, refetch } = useQuery({
    queryKey,
    queryFn: async () => {
      const requests = await withConfirmationNumbers(await api.groupInvites.listRequests({ groupId }))
      // 見せていた番号が替わったら、承認の前にもう一度確かめてもらう
      const before = queryClient.getQueryData<{ userId: string; confirmation: string | null; isChanged: boolean }[]>(queryKey)
      return requests.map((request) => {
        const shown = before?.find((other) => other.userId === request.userId)
        const isChanged = shown !== undefined && (shown.isChanged || shown.confirmation !== request.confirmation)
        return { ...request, isChanged }
      })
    },
    enabled: !disabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
  })
  const requests = data ?? []
  type Request = (typeof requests)[number]
  const [rejecting, setRejecting] = useState<Request | null>(null)

  // 開いている間に申し込みが増えたら（同期の応答の件数）、読み直す
  const count = requestCounts.get(groupId) ?? 0
  const seenCount = useRef(count)
  useEffect(() => {
    if (seenCount.current === count) return
    seenCount.current = count
    if (!disabled) void refetch()
  }, [count, disabled, refetch])

  const nameOf = ({ name, email }: Pick<Request, "name" | "email">) => name || email
  /** 鍵をなくしたメンバーからの申し込みか */
  const isRekey = ({ kind }: Pick<Request, "kind">) => kind === "rekey"

  const run = async (request: Request, work: () => Promise<unknown>) => {
    setBusyId(request.userId)
    setError(null)
    try {
      await work()
      await refetch()
    } catch (failure) {
      const { data: latest } = await refetch()
      // 応答は届かなかったが、済んでいた
      const isDone = serverErrorCode(failure) === null && latest?.every(({ userId: id }) => id !== request.userId)
      if (!isDone) setError(inviteErrorMessage(failure))
    } finally {
      setBusyId(null)
      void onApproved()
    }
  }

  const approve = (request: Request) =>
    run(request, async () => {
      if (!groupKeyring) throw new GroupKeyWaitingError()
      await retryWithNewKey(sync, () => approveRequest(groupKeyring, api.groupInvites, groupId, request))
      showToast({
        message: isRekey(request) ? `${nameOf(request)}さんに鍵を渡しました` : `${nameOf(request)}さんが参加しました`,
      })
    })

  // 申し込みがあると知らせておいて、読めなかったときに何も出ないままにしない
  if (data === undefined && isError && count > 0) {
    return (
      <p role="alert" className="text-sm font-medium text-red-600" data-testid="join-request-error">
        {E2EE_MESSAGES.network}
      </p>
    )
  }
  if (requests.length === 0 && !error) return null

  return (
    <section aria-label="承認待ちの申し込み" data-testid="join-requests">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-gray-500">
        <UserPlus className="h-4 w-4" aria-hidden="true" />
        承認待ち ({requests.length}人)
      </h2>
      {error && (
        <p role="alert" className="mb-3 text-sm font-medium text-red-600" data-testid="join-request-error">
          {error}
        </p>
      )}
      <ul className="space-y-3">
        {requests.map((request) => (
          <li key={request.userId} className="rounded-xl bg-white p-4 shadow-sm" data-testid="join-request">
            <p className="break-words font-semibold text-gray-900">{request.name || "（名前なし）"}</p>
            <p className="break-all text-sm text-gray-500">{request.email}</p>
            {isRekey(request) && (
              <p className="mt-1 text-sm text-gray-700">グループのメンバーです。鍵を渡してほしいと申し込んでいます</p>
            )}
            {request.confirmation === null ? (
              <p className="mt-2 text-sm font-medium text-red-600">
                {isRekey(request)
                  ? "この申し込みは承認できません。断って、もう一度申し込んでもらってください"
                  : "この申し込みは承認できません。断って、もう一度招待してください"}
              </p>
            ) : (
              <>
                {request.isChanged && (
                  <p role="alert" className="mt-2 text-sm font-medium text-red-600" data-testid="join-request-changed">
                    確認番号が変わりました。もう一度確かめてください
                  </p>
                )}
                <ConfirmationNumber value={request.confirmation} />
                <p className="mt-1 text-sm text-gray-500">
                  {isRekey(request)
                    ? "本人が申し込んだのか、確かめてから承認してください。電話などで番号を確かめると、より安全です"
                    : "招待した人の申し込みか、名前とアドレスを確かめてから承認してください。電話などで番号を確かめると、より安全です"}
                </p>
              </>
            )}
            {request.stopsAgents && (
              <p className="mt-2 text-sm font-medium text-gray-900" data-testid="join-request-stops-agents">
                {AGENT_APPROVE_NOTICE}
              </p>
            )}
            <div className="mt-3 flex gap-2">
              <Button
                variant="ghost"
                className="flex-1"
                disabled={disabled || busyId !== null}
                onClick={() => setRejecting(request)}
                aria-label={`${nameOf(request)}さんの申し込みを断る`}
                data-testid="join-request-reject"
              >
                断る
              </Button>
              <Button
                className="flex-1"
                disabled={disabled || busyId !== null || request.confirmation === null}
                onClick={() => void approve(request)}
                aria-label={`${nameOf(request)}さんを承認`}
                data-testid="join-request-approve"
              >
                {busyId === request.userId ? "送信中..." : "承認"}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        isOpen={rejecting !== null}
        onClose={() => setRejecting(null)}
        onConfirm={() => {
          const target = rejecting
          if (target) void run(target, () => api.groupInvites.reject({ groupId, userId: target.userId }))
        }}
        title="申し込みを断る"
        message={`${rejecting ? nameOf(rejecting) : ""}さんの申し込みを断りますか？${
          rejecting && isRekey(rejecting)
            ? "メンバーのままで、もう一度申し込めます。"
            : "この人への招待も取り消されます。"
        }`}
        confirmLabel="断る"
        confirmVariant="danger"
      />
    </section>
  )
}
