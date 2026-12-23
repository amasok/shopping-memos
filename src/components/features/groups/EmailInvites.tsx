"use client"

import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { E2EE_MESSAGES, formatDateTime } from "@/components/features/e2ee/messages"
import { useE2eeApi } from "@/components/features/e2ee/useE2eeApi"
import { Button, ConfirmDialog, Input } from "@/components/ui"
import { normalizeEmail } from "@/shared/schemas/email"
import type { GroupInviteMailResult } from "@/shared/schemas/groupInvites"
import { inviteErrorMessage, MAIL_RESULT } from "./inviteMessages"

interface Invite {
  id: string
  email: string
}

/** 暗号化したグループの、メールの招待の入力と一覧（オーナーだけ。#300。design-invite.md の「メールと承認」） */
export function EmailInvites({
  groupId,
  userId,
  disabled = false,
}: {
  groupId: string
  userId: string
  /** オフラインなど、サーバーに送れないとき */
  disabled?: boolean
}) {
  const api = useE2eeApi(userId)
  const [email, setEmail] = useState("")
  const [inputError, setInputError] = useState<string | null>(null)
  const [isBusy, setIsBusy] = useState(false)
  const [result, setResult] = useState<GroupInviteMailResult | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState<Invite | null>(null)

  const { data: invites, isError, refetch } = useQuery({
    queryKey: ["groupInvites", "list", userId, groupId],
    queryFn: () => api.groupInvites.list({ groupId }),
    enabled: !disabled,
    staleTime: 0,
  })

  const run = async (onError: (message: string) => void, work: () => Promise<void>) => {
    setIsBusy(true)
    setInputError(null)
    setListError(null)
    setResult(null)
    try {
      await work()
    } catch (error) {
      onError(inviteErrorMessage(error))
    } finally {
      await refetch()
      setIsBusy(false)
    }
  }

  const send = (address: string, onError: (message: string) => void) =>
    run(onError, async () => {
      const { mail } = await api.groupInvites.invite({ groupId, email: address })
      setResult(mail)
      setEmail("")
    })

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    if (isBusy || disabled) return
    const address = normalizeEmail(email)
    if (!address) {
      setInputError("メールアドレスの形式が正しくありません")
      return
    }
    void send(address, setInputError)
  }

  return (
    <div className="space-y-5">
      <form onSubmit={handleSubmit} noValidate className="space-y-3">
        <Input
          label="招待する人のメールアドレス"
          name="inviteEmail"
          type="email"
          inputMode="email"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={email}
          onChange={(event) => {
            setEmail(event.target.value)
            setInputError(null)
          }}
          placeholder="例: hanako@example.com"
          error={inputError ?? undefined}
          data-testid="email-invite-input"
        />
        <p className="text-sm text-gray-500">
          このアドレスでログインした人だけが参加を申し込めます。申し込みが届いたら、この画面で承認してください
        </p>
        <Button
          type="submit"
          className="w-full"
          disabled={!email.trim() || isBusy || disabled}
          data-testid="email-invite-submit"
        >
          {isBusy ? "送信中..." : "招待する"}
        </Button>
        <p
          role="status"
          className={result === "sent" ? "text-sm font-medium text-green-700" : "text-sm font-medium text-red-600"}
          data-testid="email-invite-result"
        >
          {result && MAIL_RESULT[result]}
        </p>
      </form>

      {isError && (
        <p role="alert" className="text-sm text-red-600">
          {E2EE_MESSAGES.network}
        </p>
      )}
      {/* 押した招待が一覧からなくなっても、理由を出す */}
      {listError && (
        <p role="alert" className="text-sm font-medium text-red-600" data-testid="email-invite-list-error">
          {listError}
        </p>
      )}
      {invites && invites.length > 0 && (
        <section aria-label="招待中の人">
          <h3 className="mb-2 text-sm font-semibold text-gray-500">招待中の人</h3>
          <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200">
            {invites.map((invite) => (
              <li key={invite.id} className="p-3" data-testid="email-invite-item">
                <p className="break-all font-medium text-gray-900">{invite.email}</p>
                <p className="text-sm text-gray-500">{formatDateTime(invite.expiresAt)}まで有効</p>
                <div className="mt-1 flex justify-end gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={isBusy || disabled}
                    onClick={() => void send(invite.email, setListError)}
                    aria-label={`${invite.email} にもう一度送る`}
                    data-testid="email-invite-resend"
                  >
                    もう一度送る
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={isBusy || disabled}
                    onClick={() => setCancelling(invite)}
                    aria-label={`${invite.email} への招待を取り消す`}
                    data-testid="email-invite-cancel"
                  >
                    取り消す
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {/* 確認を Esc で閉じるときに、後ろのシートまで閉じない */}
      <div onKeyDown={(event) => event.stopPropagation()}>
        <ConfirmDialog
          isOpen={cancelling !== null}
          onClose={() => setCancelling(null)}
          onConfirm={() => {
            const inviteId = cancelling?.id
            if (inviteId) void run(setListError, async () => void (await api.groupInvites.cancel({ groupId, inviteId })))
          }}
          title="招待を取り消す"
          message={`${cancelling?.email ?? ""} への招待を取り消しますか？届いている参加の申し込みもなくなります。`}
          confirmLabel="取り消す"
          cancelLabel="閉じる"
          confirmVariant="danger"
        />
      </div>
    </div>
  )
}
