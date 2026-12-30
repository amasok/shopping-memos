"use client"

import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { BottomSheet, Button, EmptyState, Input, LoadingPage, PageContainer } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { useToast } from "@/contexts/ToastContext"
import { cn } from "@/lib/utils"
import { useCreateGroup, useGroups } from "@/hooks/data"
import { GroupEncryptionSetup } from "@/components/features/groups/GroupEncryptionSetup"
import { GroupLoginPrompt } from "@/components/features/groups/GroupLoginPrompt"
import { ReceivedInvites } from "@/components/features/groups/ReceivedInvites"
import { RequestBadge } from "@/components/features/groups/RequestBadge"
import { OnlineOnlyHint } from "@/components/features/sync/OnlineOnlyHint"
import { useFieldRule } from "@/hooks/useFieldRule"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"
import { IdentityNotReadyError } from "@/modules/e2ee/application/client/groupInvites"
import { GroupCreationWaitError } from "@/modules/e2ee/application/client/newGroup"
import { TEXT_LIMITS } from "@/shared/schemas/limits"
import { ChevronRight, Plus, ScanQrCode, UserPlus, Users } from "lucide-react"
import dynamic from "next/dynamic"
import Link from "next/link"
import { useState } from "react"

// QR コードの読み取りは、開いたときだけ読み込む（#300）
const GroupQrScanner = dynamic(
  () => import("@/components/features/groups/GroupQrScanner").then((module) => module.GroupQrScanner),
  { ssr: false }
)

/** オフラインで押せない作成・参加に添える文の id（#62 O9 の D6） */
const ONLINE_ONLY_HINT_ID = "groups-online-only-hint"

export default function GroupsPage() {
  const { user, isLoading: authLoading } = useAuth()
  const { showError, showToast } = useToast()
  // グループの作成・参加はサーバーに送る操作なので、ローカルファーストでオフラインのときは押せない（#62 O9 の D6）
  const onlineOnly = useOnlineOnly()
  const [isCreateSheetOpen, setIsCreateSheetOpen] = useState(false)
  const [newGroupName, setNewGroupName] = useState("")
  const nameRule = useFieldRule("groupName")
  const [isCreating, setIsCreating] = useState(false)
  /** まだ作れない理由（暗号化の準備か、待つこと）。作成のシートの中に出す（#438） */
  const [notReady, setNotReady] = useState<IdentityNotReadyError | GroupCreationWaitError | null>(null)
  const [isJoinSheetOpen, setIsJoinSheetOpen] = useState(false)
  const [isScanning, setIsScanning] = useState(false)

  // ユーザーが所属するグループを取得（サーバーから）
  const { groups, isLoading: isGroupsLoading, refetch: refetchGroups } = useGroups()

  const isLoading = authLoading || isGroupsLoading

  const createGroup = useCreateGroup()

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!user || !newGroupName.trim()) return
    if (!nameRule.check(newGroupName.trim())) return

    setIsCreating(true)
    setNotReady(null)
    try {
      // サーバーでグループを作成
      await createGroup(newGroupName.trim())

      // 最新のグループ一覧を取り直す（merge 済みなら同期して所属グループのキャッシュを更新する。#62 O7）。
      // できなくても作成は済んでいるので、失敗と知らせない（もう一度押すと、同じグループが 2 つできるため）
      await Promise.resolve(refetchGroups()).catch(() => {})

      setNewGroupName("")
      setIsCreateSheetOpen(false)
    } catch (error) {
      if (error instanceof IdentityNotReadyError || error instanceof GroupCreationWaitError) {
        setNotReady(error)
        return
      }
      console.error("Failed to create group:", error)
      showError("グループを作成できませんでした")
    } finally {
      setIsCreating(false)
    }
  }

  const closeCreateSheet = () => {
    setIsCreateSheetOpen(false)
    setNotReady(null)
  }

  const closeJoinSheet = () => setIsJoinSheetOpen(false)

  // 未ログイン時はログイン促進画面
  if (!authLoading && !user) {
    return (
      <AppLayout showBottomNav={false}>
        <Header title="グループ管理" showBackButton backHref="/settings" />
        <PageContainer>
          <GroupLoginPrompt />
        </PageContainer>
      </AppLayout>
    )
  }

  // 作成・参加の途中の同期で読み込み中になっても、開いているシートを作り直さない（カメラをまた開いてしまう。#300）
  if (isLoading && !isJoinSheetOpen && !isCreateSheetOpen) {
    return (
      <AppLayout showBottomNav={false}>
        <Header title="グループ管理" showBackButton backHref="/settings" />
        <PageContainer>
          <LoadingPage />
        </PageContainer>
      </AppLayout>
    )
  }

  const hasGroups = (groups?.length ?? 0) > 0

  return (
    <AppLayout showBottomNav={false}>
      <Header title="グループ管理" showBackButton backHref="/settings" />
      <PageContainer>
        <div className="space-y-4">
          {/* 作成・参加ボタン */}
          <div className="flex gap-3">
            <Button
              className="flex-1"
              onClick={() => setIsCreateSheetOpen(true)}
              disabled={onlineOnly.disabled}
              aria-describedby={onlineOnly.disabled ? ONLINE_ONLY_HINT_ID : undefined}
              data-testid="group-create-button"
            >
              <Plus className="mr-2 h-5 w-5" />
              作成
            </Button>
            <Button
              variant="secondary"
              className="flex-1"
              onClick={() => {
                setIsScanning(false)
                setIsJoinSheetOpen(true)
              }}
              disabled={onlineOnly.disabled}
              aria-describedby={onlineOnly.disabled ? ONLINE_ONLY_HINT_ID : undefined}
              data-testid="group-join-button"
            >
              <UserPlus className="mr-2 h-5 w-5" />
              参加
            </Button>
          </div>
          <OnlineOnlyHint id={ONLINE_ONLY_HINT_ID} hint={onlineOnly.hint} />
          {user && <ReceivedInvites userId={user.id} disabled={onlineOnly.disabled} onChanged={refetchGroups} />}

          {/* グループ一覧 */}
          {!hasGroups ? (
            <EmptyState
              icon={<Users className="h-16 w-16" />}
              title="グループがありません"
              description="グループを作成して家族を招待しましょう"
              data-testid="groups-empty-state"
            />
          ) : (
            <ul className="space-y-3" data-testid="groups-list">
              {groups?.map((group) => (
                <GroupListItem key={group.id} group={group} />
              ))}
            </ul>
          )}
        </div>
      </PageContainer>

      {/* グループ作成シート */}
      <BottomSheet
        isOpen={isCreateSheetOpen}
        onClose={closeCreateSheet}
        title="グループを作成"
      >
        <form onSubmit={handleCreateGroup} className="space-y-6">
          <Input
            label="グループ名"
            name="groupName"
            value={newGroupName}
            maxLength={TEXT_LIMITS.groupName}
            onChange={(e) => {
              setNewGroupName(e.target.value)
              setNotReady(null)
              nameRule.clear()
            }}
            error={nameRule.error ?? undefined}
            placeholder="例: 田中家"
            autoFocus
            data-testid="group-create-name-input"
          />
          <Button
            type="submit"
            className="w-full"
            disabled={!newGroupName.trim() || isCreating || onlineOnly.disabled}
            data-testid="group-create-submit"
          >
            {isCreating ? "作成中..." : "作成"}
          </Button>
        </form>
        {/* 準備の部品のボタンと入力で作成が送られないように、form の外に置く */}
        {notReady && user && (
          <div className="mt-6 space-y-4" data-testid="group-create-not-ready">
            <p className="text-sm text-red-600" role="alert">
              {notReady.message}
            </p>
            {notReady instanceof IdentityNotReadyError && (
              <GroupEncryptionSetup
                userId={user.id}
                disabled={onlineOnly.disabled}
                onPrepared={() => setNotReady(null)}
              />
            )}
          </div>
        )}
      </BottomSheet>

      {/* グループ参加シート */}
      <BottomSheet
        isOpen={isJoinSheetOpen}
        onClose={closeJoinSheet}
        title="グループに参加"
      >
        {isScanning && user ? (
          // 閉じる動きを待たずに外して、カメラを止める
          isJoinSheetOpen && (
            <GroupQrScanner
              userId={user.id}
              disabled={onlineOnly.disabled}
              onClose={closeJoinSheet}
              onJoined={(name, isMember) => {
                showToast({ message: isMember ? `「${name}」の鍵を受け取りました` : `「${name}」に参加しました` })
                void refetchGroups()
              }}
            />
          )
        ) : (
          <>
            <Button
              className="w-full"
              disabled={onlineOnly.disabled}
              onClick={() => setIsScanning(true)}
              data-testid="group-qr-scan-button"
            >
              <ScanQrCode className="mr-2 h-5 w-5" aria-hidden="true" />
              QR コードを読み取る
            </Button>
            <p className="mt-2 text-sm text-gray-500">
              招待する人のグループの画面に出した QR コードを読み取ります。メールで招待されたときは、「グループ管理」の画面に届いた招待から参加できます
            </p>
          </>
        )}
      </BottomSheet>
    </AppLayout>
  )
}

function GroupListItem({ group }: { group: { id: string; name: string; memberCount: number } }) {
  return (
    <li data-testid={`group-item-${group.id}`}>
      <Link
        href={`/groups/${group.id}`}
        className={cn(
          "flex items-center justify-between rounded-xl bg-white p-4 shadow-sm",
          "transition-colors hover:bg-gray-50"
        )}
      >
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-purple-100">
            <Users className="h-5 w-5 text-purple-600" />
          </div>
          <div>
            <p className="font-semibold text-gray-900">{group.name}</p>
            <p className="text-sm text-gray-500">{group.memberCount}人のメンバー</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <RequestBadge groupId={group.id} />
          <ChevronRight className="h-5 w-5 text-gray-400" />
        </div>
      </Link>
    </li>
  )
}
