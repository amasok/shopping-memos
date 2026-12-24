"use client"

import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { headerIconButtonClass, headerShellClass } from "@/components/layouts/headerStyles"
import { AccountDeletionBanner } from "@/components/features/account/AccountDeletionBanner"
import { EncryptedInvites } from "@/components/features/groups/EncryptedInvites"
import { GroupDepartureNotice } from "@/components/features/groups/GroupDepartureNotice"
import { GroupEncryptionSetup } from "@/components/features/groups/GroupEncryptionSetup"
import { GroupKeyHandover } from "@/components/features/groups/GroupKeyHandover"
import { GROUP_KEY_WAITING_ID, GroupKeyWaiting } from "@/components/features/groups/GroupKeyWaiting"
import { GroupLoginPrompt } from "@/components/features/groups/GroupLoginPrompt"
import { GroupReadiness } from "@/components/features/groups/GroupReadiness"
import { JoinRequests } from "@/components/features/groups/JoinRequests"
import { ConnectionBanner } from "@/components/features/sync/ConnectionBanner"
import { OnlineOnlyHint } from "@/components/features/sync/OnlineOnlyHint"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"
import { BottomSheet, Button, LoadingPage, PageContainer } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { useToast } from "@/contexts/ToastContext"
import { type GroupMember } from "@/lib/db"
import { cn } from "@/lib/utils"
import { trpc } from "@/infrastructure/trpc/client"
import { useGroup } from "@/hooks/data"
import { codeOf } from "@/modules/e2ee/application/client/groupHandover"
import { GroupKeyWaitingError } from "@/modules/e2ee/application/client/groupKeyring"
import { isInviteCodeExpired } from "@/modules/identity/domain/entities/InviteCode"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import {
  Check,
  Copy,
  Crown,
  KeyRound,
  LogOut,
  MoreVertical,
  Pencil,
  RefreshCw,
  Share2,
  Trash2,
  User,
  UserMinus,
  Users,
} from "lucide-react"
import { useParams, useRouter } from "next/navigation"
import { useEffect, useState } from "react"

/** オフラインで押せない操作に添える文の id（#62 O9 の D6） */
const ONLINE_ONLY_HINT_ID = "group-online-only-hint"

/** 鍵の渡し方のシート。required は、渡さないと抜けられない（外せない）と断られたとき */
type Handover = "closed" | "open" | "required"

/** サーバーからの型は user オブジェクトにネストされている */
const memberNameOf = (member: GroupMember | { user: { name: string } }) =>
  "user" in member ? member.user.name : member.userName

const isConflict = (error: unknown) => (error as { data?: { code?: unknown } | null } | null)?.data?.code === "CONFLICT"

export default function GroupDetailPage() {
  const params = useParams()
  const router = useRouter()
  const { user, isLoading: isAuthLoading } = useAuth()
  const { showError, showToast } = useToast()
  const groupId = params.id as string

  const [showMenu, setShowMenu] = useState(false)
  const [isEditingName, setIsEditingName] = useState(false)
  const [editName, setEditName] = useState("")
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  /** 消すと読めなくなるものがあると、サーバーに断られた */
  const [losesData, setLosesData] = useState(false)
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false)
  const [showInviteSheet, setShowInviteSheet] = useState(false)
  const [handover, setHandover] = useState<Handover>("closed")
  const [isRegeneratingCode, setIsRegeneratingCode] = useState(false)
  const [isTogglingInvite, setIsTogglingInvite] = useState(false)
  const [copiedCode, setCopiedCode] = useState(false)
  const [removeMemberTarget, setRemoveMemberTarget] = useState<GroupMember | null>(null)
  const [isProcessing, setIsProcessing] = useState(false)
  // 名前の変更・削除・退出・メンバーの削除・招待の切り替え・再発行はサーバーに送る操作なので、
  // ローカルファーストでオフラインのときは押せない（開いたあとにオフラインになったとき。#62 O9 の D6）
  const onlineOnly = useOnlineOnly()
  const offlineDisabled = onlineOnly.disabled
  const hintRef = offlineDisabled ? ONLINE_ONLY_HINT_ID : undefined

  // サーバーからグループとメンバーを取得
  const {
    group,
    members,
    isLoading: isGroupLoading,
    refetch: refetchGroup,
    syncGroups,
    syncNow,
    sealName,
    isEncrypted,
    isCheckingEncryption,
    keyStatus,
  } = useGroup({ groupId })

  const isLoading = isGroupLoading
  // メンバー情報からオーナーかどうかを判定
  const myMembership = members?.find((m) => m.userId === user?.id)
  const isOwner = myMembership?.role === "owner"
  // 暗号化したグループでは、8 文字のコードを使わず、オーナーだけが招待する（#300）。
  // どちらのグループか分かるまでは、使えないコードを出さないように、招待を出さない
  const canInvite = !isCheckingEncryption && (!isEncrypted || isOwner)
  const inviteEnabled = group?.inviteEnabled ?? true
  // 招待コードの有効期限（サーバーのグループのみ。ゲストのローカルグループには無い）
  const inviteCodeExpiresAt =
    group && "inviteCodeExpiresAt" in group ? new Date(group.inviteCodeExpiresAt) : null
  const isCodeExpired = inviteCodeExpiresAt ? isInviteCodeExpired(inviteCodeExpiresAt) : false
  const expiryLabel = inviteCodeExpiresAt
    ? inviteCodeExpiresAt.toLocaleString("ja-JP", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null

  // tRPC mutations
  const regenerateInviteCodeMutation = trpc.identity.regenerateInviteCode.useMutation({
    onSuccess: () => {
      refetchGroup()
    },
  })
  const setInviteEnabledMutation = trpc.identity.setInviteEnabled.useMutation({
    onSuccess: () => {
      refetchGroup()
    },
  })
  const updateGroupMutation = trpc.identity.updateGroup.useMutation({
    onSuccess: () => {
      refetchGroup()
    },
  })
  const deleteGroupMutation = trpc.identity.deleteGroup.useMutation()
  const removeMemberMutation = trpc.identity.removeMember.useMutation({
    onSuccess: () => {
      refetchGroup()
    },
  })

  useEffect(() => {
    if (group) {
      // group の読み込み後に編集欄の初期値を入れるため。TODO: key か派生 state に置き換える
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setEditName(group.name)
    }
  }, [group])

  const handleSaveName = async () => {
    // 入力の Enter からも呼ばれるので、オフラインのときはここでも止める（#62 O9 の D6）
    if (!editName.trim() || offlineDisabled) return
    // 暗号化したグループなら今の鍵で包んで送る（鍵待ちなら送らない。#300）
    const send = async () => updateGroupMutation.mutateAsync({ id: groupId, name: await sealName(editName.trim()) })
    try {
      try {
        await send()
      } catch (error) {
        if (!isConflict(error)) throw error
        // 切り替えか鍵の入れ替えを、この端末がまだ知らなかった。鍵を受け取ってから 1 回だけ送り直す
        await syncNow()
        await send()
      }
      setIsEditingName(false)
    } catch (error) {
      console.error("Failed to update group name:", error)
      showError(error instanceof GroupKeyWaitingError ? error.message : "保存できませんでした")
    }
  }

  const handleRegenerateCode = async () => {
    setIsRegeneratingCode(true)
    try {
      await regenerateInviteCodeMutation.mutateAsync({ groupId })
    } catch (error) {
      console.error("Failed to regenerate invite code:", error)
      showError("招待コードを再発行できませんでした")
    } finally {
      setIsRegeneratingCode(false)
    }
  }

  const handleToggleInviteEnabled = async () => {
    if (!group) return
    setIsTogglingInvite(true)
    try {
      await setInviteEnabledMutation.mutateAsync({
        groupId,
        enabled: !inviteEnabled,
      })
    } catch (error) {
      console.error("Failed to toggle invite enabled:", error)
      showError("招待の設定を変更できませんでした")
    } finally {
      setIsTogglingInvite(false)
    }
  }

  const handleCopyInviteCode = async () => {
    if (!group?.inviteCode) return
    await navigator.clipboard.writeText(group.inviteCode)
    setCopiedCode(true)
    setTimeout(() => setCopiedCode(false), 2000)
  }

  const handleShareInvite = async () => {
    if (!group?.inviteCode) return
    const expiryText = expiryLabel ? `（${expiryLabel}まで有効）` : ""
    const shareText = `「${group.name}」に参加しませんか？\n招待コード: ${group.inviteCode}${expiryText}`
    if (navigator.share) {
      try {
        await navigator.share({ text: shareText })
      } catch {
        // ユーザーがキャンセルした場合
      }
    } else {
      await navigator.clipboard.writeText(shareText)
      setCopiedCode(true)
      setTimeout(() => setCopiedCode(false), 2000)
    }
  }

  const handleDeleteGroup = async () => {
    setIsProcessing(true)
    try {
      await deleteGroupMutation.mutateAsync(losesData ? { id: groupId, confirmDataLoss: true } : { id: groupId })
      syncGroups()
      router.push("/groups")
    } catch (error) {
      setIsProcessing(false)
      if (codeOf(error) === E2EE_ERRORS.groupDeleteLosesData) {
        // 鍵待ちのオーナー。失うものを示して、もう一度確かめる（#300）
        setLosesData(true)
        return
      }
      console.error("Failed to delete group:", error)
      showError("削除できませんでした")
    }
  }

  const closeDeleteConfirm = () => {
    setShowDeleteConfirm(false)
    setLosesData(false)
  }

  /** 鍵待ちの人を、「鍵を渡してもらう」のある鍵待ちの知らせに移す（出ていなければ何もしない） */
  const focusKeyWaiting = () => {
    const heading = document.getElementById(GROUP_KEY_WAITING_ID)
    heading?.scrollIntoView?.({ block: "center" })
    heading?.focus()
  }

  /** 鍵待ちの人が、鍵を失わせる削除をやめて、鍵を渡してもらうほうに進む */
  const goToKeyWaiting = () => {
    closeDeleteConfirm()
    focusKeyWaiting()
  }

  const handleLeaveGroup = async () => {
    if (!user) return
    setIsProcessing(true)
    try {
      // 自分自身を削除 = グループ退出
      await removeMemberMutation.mutateAsync({ groupId, userId: user.id })
      syncGroups()
      router.push("/groups")
    } catch (error) {
      console.error("Failed to leave group:", error)
      if (codeOf(error) === E2EE_ERRORS.groupLastKeyHolder) {
        // 自分が、鍵を持つ最後の人。渡すまで抜けられないので、渡し方の案内を開く
        showToast({ tone: "error", message: "先に、ほかのメンバーに鍵を渡してください" })
        setShowLeaveConfirm(false)
        setHandover("required")
      } else {
        showError("退出できませんでした")
      }
      setIsProcessing(false)
    }
  }

  const handleRemoveMember = async () => {
    if (!removeMemberTarget) return
    setIsProcessing(true)
    try {
      await removeMemberMutation.mutateAsync({ groupId, userId: removeMemberTarget.userId })
      setRemoveMemberTarget(null)
    } catch (error) {
      console.error("Failed to remove member:", error)
      if (codeOf(error) === E2EE_ERRORS.groupLastKeyHolder) {
        // 外そうとした人が、鍵を持つ最後の人。自分は鍵待ちなので、先にその人から渡してもらう
        showToast({
          tone: "error",
          message: `鍵を持っているのは${memberNameOf(removeMemberTarget)}さんだけです。先に、鍵を渡してもらってください`,
        })
        setRemoveMemberTarget(null)
        focusKeyWaiting()
      } else {
        showError("メンバーを削除できませんでした")
      }
    } finally {
      setIsProcessing(false)
    }
  }

  // ゲストにはログインの案内だけを出す（グループがあるかどうかは言わない。#388）
  if (!isAuthLoading && !user) {
    return (
      <AppLayout showBottomNav={false}>
        <Header title="グループ" showBackButton backHref="/groups" />
        <PageContainer>
          <GroupLoginPrompt />
        </PageContainer>
      </AppLayout>
    )
  }

  if (isLoading) {
    return (
      <AppLayout showBottomNav={false}>
        <Header title="グループ" showBackButton backHref="/groups" />
        <PageContainer>
          <LoadingPage />
        </PageContainer>
      </AppLayout>
    )
  }

  if (!group) {
    return (
      <AppLayout showBottomNav={false}>
        <Header title="グループ" showBackButton backHref="/groups" />
        <PageContainer>
          <div className="py-8 text-center">
            <p className="text-base text-gray-500">グループが見つかりません</p>
          </div>
        </PageContainer>
      </AppLayout>
    )
  }

  return (
    <AppLayout showBottomNav={false}>
      {/* カスタムヘッダー */}
      <header className={headerShellClass}>
        <div className="mx-auto flex h-14 max-w-lg items-center justify-between px-2">
          <button
            type="button"
            onClick={() => router.push("/groups")}
            className={headerIconButtonClass}
            aria-label="戻る"
          >
            <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
          </button>

          {isEditingName ? (
            <div className="flex flex-1 items-center gap-2 px-2">
              <input
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                autoFocus
                data-testid="group-name-input"
                className={cn(
                  "min-w-0 flex-1 rounded-lg border-2 border-blue-500 bg-white px-3 py-1.5",
                  "text-base font-semibold text-gray-900",
                  "focus:outline-none"
                )}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    handleSaveName()
                  }
                  if (e.key === "Escape") {
                    setIsEditingName(false)
                    setEditName(group.name)
                  }
                }}
              />
              <Button
                size="sm"
                onClick={handleSaveName}
                disabled={offlineDisabled}
                aria-describedby={hintRef}
                data-testid="group-name-save"
              >
                保存
              </Button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => isOwner && setIsEditingName(true)}
              className={cn(
                "flex min-w-0 items-center gap-1 rounded-lg px-1 text-lg font-semibold text-white",
                isOwner && "active:bg-white/20"
              )}
              disabled={!isOwner || offlineDisabled}
              aria-describedby={isOwner ? hintRef : undefined}
              data-testid="group-name"
            >
              <span className="truncate">{group.name}</span>
              {isOwner && <Pencil className="h-4 w-4 shrink-0 text-white/80" />}
            </button>
          )}

          <div className="relative">
            <button
              type="button"
              onClick={() => setShowMenu(!showMenu)}
              className={headerIconButtonClass}
              aria-label="メニュー"
              data-testid="group-menu-button"
            >
              <MoreVertical className="h-5 w-5" />
            </button>
            {showMenu && (
              <>
                <div
                  className="fixed inset-0 z-10"
                  onClick={() => setShowMenu(false)}
                />
                <div className="absolute right-0 top-full z-20 mt-1 w-48 rounded-lg bg-white py-1 shadow-lg ring-1 ring-black/5">
                  {canInvite && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowMenu(false)
                        setShowInviteSheet(true)
                      }}
                      className="flex w-full items-center gap-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                      data-testid="group-menu-invite"
                    >
                      <Share2 className="h-4 w-4" />
                      メンバーを招待
                    </button>
                  )}
                  {keyStatus === "held" && (members?.length ?? 0) > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowMenu(false)
                        setHandover("open")
                      }}
                      className="flex w-full items-center gap-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                      data-testid="group-menu-handover"
                    >
                      <KeyRound className="h-4 w-4" />
                      メンバーに鍵を渡す
                    </button>
                  )}
                  {isOwner ? (
                    <button
                      type="button"
                      onClick={() => {
                        setShowMenu(false)
                        setShowDeleteConfirm(true)
                      }}
                      disabled={offlineDisabled}
                      aria-describedby={hintRef}
                      className="flex w-full items-center gap-2 px-4 py-2 text-sm text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
                      data-testid="group-menu-delete"
                    >
                      <Trash2 className="h-4 w-4" />
                      グループを削除
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setShowMenu(false)
                        setShowLeaveConfirm(true)
                      }}
                      disabled={offlineDisabled}
                      aria-describedby={hintRef}
                      className="flex w-full items-center gap-2 px-4 py-2 text-sm text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
                      data-testid="group-menu-leave"
                    >
                      <LogOut className="h-4 w-4" />
                      グループから退出
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
        {/* バーの下にオフラインの知らせ（#62 O9）と、退会の申し込みの知らせ（#360） */}
        <ConnectionBanner />
        <AccountDeletionBanner />
      </header>

      <PageContainer>
        <div className="space-y-6">
          <OnlineOnlyHint id={ONLINE_ONLY_HINT_ID} hint={onlineOnly.hint} />
          {user && <GroupDepartureNotice groupId={groupId} userId={user.id} disabled={offlineDisabled} />}
          {user && <GroupEncryptionSetup groupId={groupId} userId={user.id} disabled={offlineDisabled} />}
          {user && !isEncrypted && !isCheckingEncryption && (
            <GroupReadiness
              groupId={groupId}
              userId={user.id}
              members={(members ?? []).map((member) => ({ userId: member.userId, name: memberNameOf(member as GroupMember) }))}
              disabled={offlineDisabled}
            />
          )}
          {user && isEncrypted && (
            <GroupKeyWaiting groupId={groupId} userId={user.id} disabled={offlineDisabled} onReceived={refetchGroup} />
          )}
          {/* 参加はオーナーだけ、鍵の渡し直しは鍵を持つメンバーならだれでも承認できる（承認できるものだけが出る） */}
          {user && isEncrypted && (
            <JoinRequests groupId={groupId} userId={user.id} disabled={offlineDisabled} onApproved={refetchGroup} />
          )}
          {/* メンバー一覧 */}
          <section data-testid="group-members-section">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-500">
                <Users className="h-4 w-4" />
                メンバー ({members?.length ?? 0}人)
              </h2>
              {canInvite && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setShowInviteSheet(true)}
                  disabled={!isEncrypted && !inviteEnabled}
                  data-testid="group-invite-button"
                >
                  <Share2 className="mr-1 h-4 w-4" />
                  招待
                </Button>
              )}
            </div>
            <ul className="divide-y divide-gray-100 rounded-xl bg-white shadow-sm">
              {members?.map((member) => {
                const memberName = memberNameOf(member as GroupMember)
                const memberEmail = "user" in member ? member.user.email : (member as GroupMember).userEmail
                return (
                  <li key={member.id} className="flex items-center justify-between p-4" data-testid={`group-member-${member.userId}`}>
                    <div className="flex items-center gap-3">
                      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gray-100">
                        <User className="h-5 w-5 text-gray-600" />
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <p className="font-semibold text-gray-900">
                            {memberName}
                            {member.userId === user?.id && (
                              <span className="ml-1 text-sm font-normal text-gray-500">
                                (あなた)
                              </span>
                            )}
                          </p>
                          {member.role === "owner" && (
                            <Crown className="h-4 w-4 text-yellow-500" />
                          )}
                        </div>
                        <p className="text-sm text-gray-500">{memberEmail}</p>
                      </div>
                    </div>
                    {isOwner && member.userId !== user?.id && (
                      <button
                        type="button"
                        onClick={() => setRemoveMemberTarget(member as GroupMember)}
                        disabled={offlineDisabled}
                        aria-describedby={hintRef}
                        className="flex h-9 w-9 items-center justify-center rounded-full text-gray-400 hover:bg-red-50 hover:text-red-500 disabled:cursor-not-allowed disabled:opacity-50"
                        aria-label="メンバーを削除"
                        data-testid="group-member-remove"
                      >
                        <UserMinus className="h-5 w-5" />
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          </section>

          {/* 招待コード */}
          {isOwner && !isEncrypted && !isCheckingEncryption && (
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
                  disabled={isTogglingInvite || offlineDisabled}
                  aria-describedby={hintRef}
                  onClick={handleToggleInviteEnabled}
                  data-testid="group-invite-toggle"
                  className={cn(
                    "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out",
                    inviteEnabled ? "bg-blue-600" : "bg-gray-200",
                    (isTogglingInvite || offlineDisabled) && "opacity-50"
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
                      onClick={handleCopyInviteCode}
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
                      disabled={isRegeneratingCode || !inviteEnabled || offlineDisabled}
                      aria-describedby={hintRef}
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
          )}
        </div>
      </PageContainer>

      {/* 招待シート */}
      <BottomSheet
        isOpen={showInviteSheet}
        onClose={() => setShowInviteSheet(false)}
        title="メンバーを招待"
      >
        <div className="space-y-4">
          {isEncrypted ? (
            // 閉じる動きを待たずに外して、QR コードを画面から消す
            showInviteSheet &&
            user &&
            isOwner && (
              <EncryptedInvites
                groupId={groupId}
                userId={user.id}
                disabled={offlineDisabled}
                onQrClosed={refetchGroup}
              />
            )
          ) : isCheckingEncryption ? null : !inviteEnabled ? (
            <div className="rounded-lg bg-yellow-50 p-4 text-center">
              <p className="text-sm font-medium text-yellow-800">
                招待が一時停止中です
              </p>
              <p className="mt-1 text-sm text-yellow-600">
                オーナーが招待を再開するまでお待ちください
              </p>
            </div>
          ) : isCodeExpired ? (
            <div className="rounded-lg bg-yellow-50 p-4 text-center">
              <p className="text-sm font-medium text-yellow-800">
                招待コードの有効期限が切れています
              </p>
              <p className="mt-1 text-sm text-yellow-600">
                オーナーが招待コードを再生成すると、再び招待できます
              </p>
            </div>
          ) : (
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
                  onClick={handleCopyInviteCode}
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
          )}
        </div>
      </BottomSheet>

      {/* グループ削除確認 */}
      <BottomSheet
        isOpen={showDeleteConfirm}
        onClose={closeDeleteConfirm}
        title="グループを削除"
      >
        <div className="space-y-4">
          <p className="text-gray-600">
            「{group.name}」を削除しますか？
          </p>
          <p className="text-sm text-red-600">
            この操作は取り消せません。すべてのメンバーがグループから削除されます。
          </p>
          {losesData && (
            <p role="alert" className="text-sm font-medium text-red-600" data-testid="group-delete-loses-data">
              先に鍵を渡し直してもらってください。このまま削除すると、鍵を持つメンバーが作ったもののほかは消えて、元に戻せません。
            </p>
          )}
          {losesData && keyStatus === "waiting" && (
            <Button className="w-full" onClick={goToKeyWaiting} disabled={isProcessing} data-testid="group-delete-ask-key">
              鍵を渡してもらう
            </Button>
          )}
          <div className="flex gap-2 pt-2">
            <Button
              variant="ghost"
              className="flex-1"
              onClick={closeDeleteConfirm}
              disabled={isProcessing}
            >
              キャンセル
            </Button>
            <Button
              variant="danger"
              className="flex-1"
              onClick={handleDeleteGroup}
              disabled={isProcessing || offlineDisabled}
              data-testid="group-delete-confirm"
            >
              {isProcessing ? "削除中..." : losesData ? "失うことを承知で削除" : "削除する"}
            </Button>
          </div>
        </div>
      </BottomSheet>

      {/* 退出確認 */}
      <BottomSheet
        isOpen={showLeaveConfirm}
        onClose={() => setShowLeaveConfirm(false)}
        title="グループから退出"
      >
        <div className="space-y-4">
          <p className="text-gray-600">
            「{group.name}」から退出しますか？
          </p>
          <div className="flex gap-2 pt-2">
            <Button
              variant="ghost"
              className="flex-1"
              onClick={() => setShowLeaveConfirm(false)}
              disabled={isProcessing}
            >
              キャンセル
            </Button>
            <Button
              variant="danger"
              className="flex-1"
              onClick={handleLeaveGroup}
              disabled={isProcessing || offlineDisabled}
              data-testid="group-leave-confirm"
            >
              {isProcessing ? "退出中..." : "退出する"}
            </Button>
          </div>
        </div>
      </BottomSheet>

      {/* メンバー削除確認 */}
      <BottomSheet
        isOpen={removeMemberTarget !== null}
        onClose={() => setRemoveMemberTarget(null)}
        title="メンバーを削除"
      >
        <div className="space-y-4">
          <p className="text-gray-600">
            {removeMemberTarget?.userName}さんをグループから削除しますか？
          </p>
          <div className="flex gap-2 pt-2">
            <Button
              variant="ghost"
              className="flex-1"
              onClick={() => setRemoveMemberTarget(null)}
              disabled={isProcessing}
            >
              キャンセル
            </Button>
            <Button
              variant="danger"
              className="flex-1"
              onClick={handleRemoveMember}
              disabled={isProcessing || offlineDisabled}
              data-testid="group-remove-member-confirm"
            >
              {isProcessing ? "削除中..." : "削除する"}
            </Button>
          </div>
        </div>
      </BottomSheet>

      {/* 鍵の渡し方（ほかのシートを閉じて開くので、背景を止める順が後になるように最後に置く） */}
      <BottomSheet isOpen={handover !== "closed"} onClose={() => setHandover("closed")} title="メンバーに鍵を渡す">
        {/* 閉じる動きを待たずに外して、QR コードを画面から消す */}
        {handover !== "closed" && user && (
          <GroupKeyHandover
            groupId={groupId}
            userId={user.id}
            isOwner={isOwner}
            isRequired={handover === "required"}
            disabled={offlineDisabled}
          />
        )}
      </BottomSheet>
    </AppLayout>
  )
}
