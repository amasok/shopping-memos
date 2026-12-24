"use client"

import { Check, Copy, RefreshCw, Share2 } from "lucide-react"
import { useState } from "react"
import { Button } from "@/components/ui"
import { useToast } from "@/contexts/ToastContext"
import { trpc } from "@/infrastructure/trpc/client"
import { cn } from "@/lib/utils"
import { isInviteCodeExpired } from "@/modules/identity/domain/entities/InviteCode"

/**
 * 暗号化していないグループの、8 文字のコードでの招待。今後消える予定なので、このファイルにまとめる（#388）。
 * 暗号化したグループの招待は EncryptedInvites
 */
interface PlainGroup {
  id: string
  name: string
  inviteCode: string
  inviteEnabled?: boolean
  inviteCodeExpiresAt?: Date | string
}

/** コードの期限と、コピー */
function useInviteCode(group: PlainGroup) {
  const [copiedCode, setCopiedCode] = useState(false)
  const expiresAt = group.inviteCodeExpiresAt ? new Date(group.inviteCodeExpiresAt) : null

  const copy = async (text: string) => {
    if (!group.inviteCode) return
    await navigator.clipboard.writeText(text)
    setCopiedCode(true)
    setTimeout(() => setCopiedCode(false), 2000)
  }

  return {
    inviteEnabled: group.inviteEnabled ?? true,
    isCodeExpired: expiresAt ? isInviteCodeExpired(expiresAt) : false,
    expiryLabel: expiresAt
      ? expiresAt.toLocaleString("ja-JP", {
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
      : null,
    copiedCode,
    copy,
  }
}

interface PlainInviteSectionProps {
  group: PlainGroup
  /** オフラインなどで、サーバーに送る操作を押せない */
  disabled: boolean
  /** 押せない理由の文の id */
  disabledHintId?: string
  /** コードか招待の設定が変わった */
  onChanged: () => unknown
}

/** グループの詳細に出す、オーナー用のコード（受け付けの切り替え・コピー・再発行） */
export function PlainInviteSection({ group, disabled, disabledHintId, onChanged }: PlainInviteSectionProps) {
  const { showError } = useToast()
  const { inviteEnabled, isCodeExpired, expiryLabel, copiedCode, copy } = useInviteCode(group)
  const [isRegeneratingCode, setIsRegeneratingCode] = useState(false)
  const [isTogglingInvite, setIsTogglingInvite] = useState(false)
  const regenerateInviteCodeMutation = trpc.identity.regenerateInviteCode.useMutation({
    onSuccess: () => {
      onChanged()
    },
  })
  const setInviteEnabledMutation = trpc.identity.setInviteEnabled.useMutation({
    onSuccess: () => {
      onChanged()
    },
  })

  const handleRegenerateCode = async () => {
    setIsRegeneratingCode(true)
    try {
      await regenerateInviteCodeMutation.mutateAsync({ groupId: group.id })
    } catch (error) {
      console.error("Failed to regenerate invite code:", error)
      showError("招待コードを再発行できませんでした")
    } finally {
      setIsRegeneratingCode(false)
    }
  }

  const handleToggleInviteEnabled = async () => {
    setIsTogglingInvite(true)
    try {
      await setInviteEnabledMutation.mutateAsync({
        groupId: group.id,
        enabled: !inviteEnabled,
      })
    } catch (error) {
      console.error("Failed to toggle invite enabled:", error)
      showError("招待の設定を変更できませんでした")
    } finally {
      setIsTogglingInvite(false)
    }
  }

  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-500">
          招待コード
        </h2>
        <button
          type="button"
          role="switch"
          aria-checked={inviteEnabled}
          aria-label="招待を有効にする"
          disabled={isTogglingInvite || disabled}
          aria-describedby={disabledHintId}
          onClick={handleToggleInviteEnabled}
          data-testid="group-invite-toggle"
          className={cn(
            "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out",
            inviteEnabled ? "bg-blue-600" : "bg-gray-200",
            (isTogglingInvite || disabled) && "opacity-50"
          )}
        >
          <span
            className={cn(
              "pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out",
              inviteEnabled ? "translate-x-5" : "translate-x-0"
            )}
          />
        </button>
      </div>
      <div className={cn("rounded-xl bg-white p-4 shadow-sm", !inviteEnabled && "opacity-50")}>
        <div className="mb-3 flex items-center justify-between">
          <code className={cn("selectable text-2xl font-bold tracking-widest", inviteEnabled ? "text-gray-900" : "text-gray-400")} data-testid="group-invite-code">
            {group.inviteCode}
          </code>
          <div className="flex gap-1">
            <button
              type="button"
              onClick={() => copy(group.inviteCode)}
              disabled={!inviteEnabled || isCodeExpired}
              className={cn(
                "flex h-9 w-9 items-center justify-center rounded-full",
                "text-gray-500 hover:bg-gray-100 hover:text-gray-700",
                "disabled:opacity-50 disabled:cursor-not-allowed"
              )}
              aria-label="コピー"
              data-testid="group-invite-copy"
            >
              {copiedCode ? (
                <Check className="h-5 w-5 text-green-600" />
              ) : (
                <Copy className="h-5 w-5" />
              )}
            </button>
            <button
              type="button"
              onClick={handleRegenerateCode}
              disabled={isRegeneratingCode || !inviteEnabled || disabled}
              aria-describedby={disabledHintId}
              className={cn(
                "flex h-9 w-9 items-center justify-center rounded-full",
                "text-gray-500 hover:bg-gray-100 hover:text-gray-700",
                "disabled:opacity-50 disabled:cursor-not-allowed"
              )}
              aria-label="再生成"
              data-testid="group-invite-regenerate"
            >
              <RefreshCw className={cn("h-5 w-5", isRegeneratingCode && "animate-spin")} />
            </button>
          </div>
        </div>
        {!inviteEnabled ? (
          <p className="text-sm text-gray-500">招待が一時停止中です</p>
        ) : isCodeExpired ? (
          <p className="text-sm text-red-600" data-testid="group-invite-expired">
            有効期限が切れています。再生成して新しいコードを共有してください
          </p>
        ) : (
          <>
            <p className="text-sm text-gray-500">
              このコードを共有して、家族をグループに招待しましょう
            </p>
            {expiryLabel && (
              <p className="mt-1 text-xs text-gray-400" data-testid="group-invite-expiry">
                {expiryLabel}まで有効
              </p>
            )}
          </>
        )}
      </div>
    </section>
  )
}

/** 「メンバーを招待」のシートの中身（メンバーならだれでも開ける） */
export function PlainInviteSheetContent({ group }: { group: PlainGroup }) {
  const { inviteEnabled, isCodeExpired, expiryLabel, copiedCode, copy } = useInviteCode(group)

  const handleShareInvite = async () => {
    if (!group.inviteCode) return
    const expiryText = expiryLabel ? `（${expiryLabel}まで有効）` : ""
    const shareText = `「${group.name}」に参加しませんか？\n招待コード: ${group.inviteCode}${expiryText}`
    if (navigator.share) {
      try {
        await navigator.share({ text: shareText })
      } catch {
        // ユーザーがキャンセルした場合
      }
    } else {
      await copy(shareText)
    }
  }

  if (!inviteEnabled) {
    return (
      <div className="rounded-lg bg-yellow-50 p-4 text-center">
        <p className="text-sm font-medium text-yellow-800">
          招待が一時停止中です
        </p>
        <p className="mt-1 text-sm text-yellow-600">
          オーナーが招待を再開するまでお待ちください
        </p>
      </div>
    )
  }

  if (isCodeExpired) {
    return (
      <div className="rounded-lg bg-yellow-50 p-4 text-center">
        <p className="text-sm font-medium text-yellow-800">
          招待コードの有効期限が切れています
        </p>
        <p className="mt-1 text-sm text-yellow-600">
          オーナーが招待コードを再生成すると、再び招待できます
        </p>
      </div>
    )
  }

  return (
    <>
      <div className="rounded-lg bg-gray-50 p-4 text-center">
        <p className="mb-2 text-sm text-gray-500">招待コード</p>
        <code className="selectable text-3xl font-bold tracking-widest text-gray-900">
          {group.inviteCode}
        </code>
        {expiryLabel && (
          <p className="mt-2 text-xs text-gray-400">{expiryLabel}まで有効</p>
        )}
      </div>
      <p className="text-sm text-gray-600">
        招待コードを共有して、家族やパートナーをグループに招待しましょう。
        招待された人は「設定」→「グループ管理」から参加できます。
      </p>
      <div className="flex gap-2">
        <Button
          variant="secondary"
          className="flex-1"
          onClick={() => copy(group.inviteCode)}
        >
          {copiedCode ? (
            <>
              <Check className="mr-2 h-5 w-5" />
              コピーしました
            </>
          ) : (
            <>
              <Copy className="mr-2 h-5 w-5" />
              コピー
            </>
          )}
        </Button>
        <Button className="flex-1" onClick={handleShareInvite}>
          <Share2 className="mr-2 h-5 w-5" />
          共有
        </Button>
      </div>
    </>
  )
}
