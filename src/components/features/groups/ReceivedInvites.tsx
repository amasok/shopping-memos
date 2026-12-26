"use client"

import { useEffect, useRef, useState } from "react"
import { Mail } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { useE2eeApi } from "@/components/features/e2ee/useE2eeApi"
import { Button, ConfirmDialog } from "@/components/ui"
import { useSync } from "@/contexts/SyncContext"
import { formatJstDateTime } from "@/lib/format"
import { requestJoin, withConfirmationNumbers } from "@/modules/e2ee/application/client/groupInvites"
import { GroupKeyWaitingError } from "@/modules/e2ee/application/client/groupKeyring"
import { inviterDisplayName } from "@/modules/e2ee/domain/groupInvite"
import { AGENT_JOIN_NOTICE } from "./agentMessages"
import { ConfirmationNumber } from "./ConfirmationNumber"
import { GroupEncryptionSetup } from "./GroupEncryptionSetup"
import { joinErrorMessage } from "./inviteMessages"

/** 承認を待っている間に、招待を読み直す間隔 */
const WAITING_INTERVAL_MS = 15_000

/**
 * 自分に届いた、グループへの招待（#300。design-invite.md の「メールと承認」）。届いていなければ何も出さない。
 * 承認されるまで、グループの名前は分からない
 */
export function ReceivedInvites({
  userId,
  disabled = false,
  onChanged,
}: {
  userId: string
  /** オフラインなど、サーバーに送れないとき */
  disabled?: boolean
  /** 申し込んだ招待がなくなった（承認されたかもしれないので、グループの一覧を読み直す） */
  onChanged: () => unknown
}) {
  const api = useE2eeApi(userId)
  const { sync, groupKeyring } = useSync()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [declining, setDeclining] = useState<string | null>(null)
  const [error, setError] = useState<{ inviteId: string; message: string } | null>(null)

  const { data, refetch } = useQuery({
    queryKey: ["groupInvites", "received", userId],
    queryFn: async () => {
      const invites = await api.groupKeys.listReceivedInvites()
      const identity = invites.some(({ requested }) => requested) ? await groupKeyring?.openOwnIdentity() : null
      const [own] = identity ? await withConfirmationNumbers([{ userId, publicKey: identity.publicKey }]) : []
      return {
        // 承認で届く鍵を受け取れるのは、申し込んだ記録のある端末だけ。ほかの端末や、記録をなくした端末でも申し込み直せるようにする
        invites: await Promise.all(
          invites.map(async (invite) => ({
            ...invite,
            // 鍵束の用意ができる前は、まだ決めない（次に読み直したときに決まる）
            isNoted: invite.requested && ((await groupKeyring?.hasJoinRequest(invite.id)) ?? true),
          }))
        ),
        confirmation: own?.confirmation ?? null,
      }
    },
    enabled: !disabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: ({ state }) =>
      state.data?.invites.some(({ requested }) => requested) ? WAITING_INTERVAL_MS : false,
  })

  /** 申し込んである招待。なくなったら、承認されたか断られた */
  const waiting = useRef<string[]>([])
  const changed = useRef(onChanged)
  useEffect(() => {
    changed.current = onChanged
  }, [onChanged])
  useEffect(() => {
    if (!data) return
    const gone = waiting.current.some((id) => !data.invites.some((invite) => invite.id === id))
    waiting.current = data.invites.filter(({ requested }) => requested).map(({ id }) => id)
    if (gone) void changed.current()
  }, [data])

  const run = async (inviteId: string, work: () => Promise<unknown>) => {
    setBusyId(inviteId)
    setError(null)
    try {
      await work()
    } catch (failure) {
      setError({ inviteId, message: joinErrorMessage(failure) })
    } finally {
      // 招待がなくなっていたら、ここで一覧からも消える
      const { data: latest } = await refetch()
      setBusyId(null)
      return latest
    }
  }

  /** agentsShown は、外部のエージェントを使うグループだと、この画面に出していたか（#428） */
  const join = async (inviteId: string, agentsShown: boolean) => {
    const latest = await run(inviteId, async () => {
      if (!groupKeyring) throw new GroupKeyWaitingError()
      // 申し込みの前に入っていたグループを、この端末に知らせておく（承認で入るグループと見分けるため）
      await sync()
      await requestJoin(groupKeyring, api.groupInvites, inviteId, { agentsAcknowledged: agentsShown })
    })
    // 応答は届かなかったが、申し込みは入っていた
    if (latest?.invites.some(({ id, isNoted }) => id === inviteId && isNoted)) setError(null)
  }

  const invites = data?.invites ?? []
  if (invites.length === 0) {
    // 押した招待がなくなっていたときは、一覧が空になっても理由を出す
    return error ? (
      <p role="alert" className="text-sm font-medium text-red-600" data-testid="received-invite-error">
        {error.message}
      </p>
    ) : null
  }

  return (
    <section aria-label="届いた招待" className="space-y-3" data-testid="received-invites">
      <GroupEncryptionSetup userId={userId} disabled={disabled} onPrepared={() => setError(null)} />
      {error && !invites.some(({ id }) => id === error.inviteId) && (
        <p role="alert" className="text-sm font-medium text-red-600" data-testid="received-invite-error">
          {error.message}
        </p>
      )}
      <ul className="space-y-3">
        {invites.map(({ id, inviterName, expiresAt, requested, isNoted, agentsOn }) => (
          <li key={id} className="rounded-xl bg-white p-4 shadow-sm" data-testid="received-invite">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-blue-100">
                <Mail className="h-5 w-5 text-blue-600" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="break-words font-semibold text-gray-900">
                  {/* 知らない人からも届きうるので、メールと同じく、文やリンクに見える名前を整えてから出す */}
                  {inviterName
                    ? `${inviterDisplayName(inviterName)}さんからグループに招待されています`
                    : "グループに招待されています"}
                </p>
                <p className="mt-0.5 text-sm text-gray-500">{formatJstDateTime(expiresAt)}まで有効</p>
                <div aria-live="polite">
                  {requested && (
                    <div data-testid="received-invite-waiting">
                      <p className="mt-2 text-sm font-semibold text-gray-900">承認を待っています</p>
                      {data?.confirmation && (
                        <>
                          <ConfirmationNumber value={data.confirmation} />
                          <p className="mt-1 text-sm text-gray-500">
                            招待した人の画面にも、同じ番号が出ます。電話などで番号を確かめると、より安全です
                          </p>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
            {error?.inviteId === id && (
              <p role="alert" className="mt-3 text-sm font-medium text-red-600" data-testid="received-invite-error">
                {error?.message}
              </p>
            )}
            {agentsOn && !isNoted && (
              <p className="mt-3 text-sm leading-relaxed text-gray-700" data-testid="received-invite-agents">
                {AGENT_JOIN_NOTICE}
              </p>
            )}
            <div className="mt-3 flex gap-2">
              <Button
                variant="ghost"
                className="flex-1"
                disabled={disabled || busyId !== null}
                onClick={() => setDeclining(id)}
                data-testid="received-invite-decline"
              >
                断る
              </Button>
              {!isNoted && (
                <Button
                  className="flex-1"
                  disabled={disabled || busyId !== null}
                  onClick={() => void join(id, agentsOn)}
                  data-testid="received-invite-join"
                >
                  {busyId === id ? "送信中..." : requested ? "この端末でも受け取る" : "参加する"}
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        isOpen={declining !== null}
        onClose={() => setDeclining(null)}
        onConfirm={() => {
          const inviteId = declining
          if (inviteId) void run(inviteId, () => api.groupInvites.decline({ inviteId }))
        }}
        title="招待を断る"
        message="この招待を断りますか？参加するには、もう一度招待してもらいます。"
        confirmLabel="断る"
        confirmVariant="danger"
      />
    </section>
  )
}
