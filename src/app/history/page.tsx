"use client"

import { GroupSelector } from "@/components/features/groups/GroupSelector"
import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { Badge, BottomSheet, Button, EmptyState, LoadingPage, PageContainer } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { useGroup } from "@/contexts/GroupContext"
import { useToast } from "@/contexts/ToastContext"
import { cn } from "@/lib/utils"
import { formatQuantity } from "@/lib/format"
import { ChevronDown, ChevronUp, History, RotateCcw, ShoppingBag, Trash2 } from "lucide-react"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useRef, useState } from "react"
import { useGroups, useHistory, useTags, useHistoryMutations } from "@/hooks/data"

function formatDate(date: Date): string {
  const month = date.getMonth() + 1
  const day = date.getDate()
  const weekdays = ["日", "月", "火", "水", "木", "金", "土"]
  const weekday = weekdays[date.getDay()]
  return `${month}/${day}（${weekday}）`
}

export default function HistoryPage() {
  // useSearchParams は Suspense が必要（静的ルートとしてプリキャッシュするため）
  return (
    <Suspense fallback={<LoadingPage />}>
      <HistoryContent />
    </Suspense>
  )
}

function HistoryContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  // リストの詳細で購入完了した直後なら、そのリストの ID（#262）
  const completedId = searchParams.get("completed")
  const { user } = useAuth()
  const { selectedGroupId, setSelectedGroupId } = useGroup()
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null)

  // サーバーファースト対応のhooksを使用
  const { groups, isLoading: isGroupsLoading } = useGroups()
  const { history, isLoading: isHistoryLoading } = useHistory()
  const { tags, isLoading: isTagsLoading } = useTags()
  const { revertHistory, deleteHistory, isReverting, isDeleting } = useHistoryMutations()
  const { showToast, showError } = useToast()

  const isLoading = isHistoryLoading || isTagsLoading || (user && isGroupsLoading)
  const isProcessing = isReverting || isDeleting

  // タグIDからタグ名を引くマップ
  const tagMap = new Map(tags?.map((tag) => [tag.id, tag]) ?? [])

  const handleRevertToList = async (historyId: string, e: React.MouseEvent) => {
    e.stopPropagation()
    try {
      await revertHistory(historyId)
      router.push("/lists")
    } catch (error) {
      console.error("Failed to revert history:", error)
      showError("リストに戻せませんでした")
    }
  }

  // 購入完了を元に戻す（#262）: 履歴の「リストに戻す」と同じ取り消しをして、リストの詳細を開く
  const undoComplete = async (listId: string) => {
    try {
      await revertHistory(listId)
      router.push(`/lists/detail?id=${encodeURIComponent(listId)}`)
    } catch (error) {
      console.error("Failed to undo completion:", error)
      showError("元に戻せませんでした")
    }
  }
  const undoCompleteRef = useRef(undoComplete)
  useEffect(() => {
    undoCompleteRef.current = undoComplete
  })

  const announcedId = useRef<string | null>(null)
  // 選んでいるグループが変わったら、まだ出していない完了の知らせはやめてクエリを消す
  // （ほかのグループのリストを完了したとき、あとで切り替えたときに遅れて出さない）。
  // 下の知らせの effect より先に置く（同じ描画で切り替わったとき、先にやめる）
  const groupAtStart = useRef(selectedGroupId)
  useEffect(() => {
    if (groupAtStart.current === selectedGroupId) return
    groupAtStart.current = selectedGroupId
    if (!completedId || announcedId.current === completedId) return
    announcedId.current = completedId
    router.replace("/history")
  }, [selectedGroupId, completedId, router])

  // 完了の直後の知らせは 1 回だけ。完了したリストが履歴に入ってから出す
  // （サーバーファーストでは、古いキャッシュの履歴にまだ無いことがある）。履歴に無い ID なら何もしない
  const hasCompletedInHistory = !!completedId && (history ?? []).some((h) => h.id === completedId)
  useEffect(() => {
    if (!completedId || !hasCompletedInHistory || announcedId.current === completedId) return
    announcedId.current = completedId
    // 読み込み直しで出直さないよう、クエリを消す
    router.replace("/history")
    showToast({
      message: "購入完了にしました",
      action: { label: "元に戻す", onClick: () => void undoCompleteRef.current(completedId) },
    })
  }, [completedId, hasCompletedInHistory, router, showToast])

  const handleDeleteHistory = async () => {
    if (!deleteTargetId) return
    try {
      await deleteHistory(deleteTargetId)
      setDeleteTargetId(null)
    } catch (error) {
      console.error("Failed to delete history:", error)
      showError("削除できませんでした")
    }
  }

  if (isLoading) {
    return (
      <AppLayout>
        <Header title="購入履歴" />
        <PageContainer>
          <LoadingPage />
        </PageContainer>
      </AppLayout>
    )
  }

  const hasHistory = (history?.length ?? 0) > 0

  return (
    <AppLayout>
      <Header title="購入履歴" />
      <PageContainer>
        {/* グループ選択（ログイン時のみ） */}
        {user && (
          <div className="mb-4">
            <GroupSelector
              selectedGroupId={selectedGroupId}
              groups={groups}
              onGroupChange={setSelectedGroupId}
            />
          </div>
        )}

        {!hasHistory ? (
          <EmptyState
            data-testid="history-empty-state"
            icon={<History className="h-16 w-16" />}
            title="購入履歴がありません"
            description="買い物リストを購入完了にすると記録されます"
          />
        ) : (
          <ul className="space-y-3" data-testid="history-list">
            {history?.map((record) => {
              const isExpanded = expandedId === record.id
              const items = record.listItems ?? []

              return (
                <li key={record.id} data-testid={`history-item-${record.id}`}>
                  <div
                    className={cn(
                      "w-full rounded-xl bg-white p-4 shadow-sm text-left"
                    )}
                  >
                    {/* ヘッダー部分（クリックで展開/折りたたみ） */}
                    <button
                      type="button"
                      data-testid={`history-toggle-${record.id}`}
                      onClick={() =>
                        setExpandedId(isExpanded ? null : record.id)
                      }
                      className="w-full text-left transition-colors hover:opacity-80"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3">
                          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gray-100">
                            <ShoppingBag className="h-5 w-5 text-gray-600" />
                          </div>
                          <div>
                            <p className="font-semibold text-gray-900">
                              {record.location || record.name || "買い物"}
                            </p>
                            <p className="text-sm text-gray-500">
                              {record.purchasedAt && formatDate(record.purchasedAt)} · {items.length}点
                            </p>
                            {!isExpanded && items.length > 0 && (
                              <p className="mt-1 text-sm text-gray-400">
                                {items
                                  .slice(0, 3)
                                  .map((item) => item.name)
                                  .join("、")}
                                {items.length > 3 && " ..."}
                              </p>
                            )}
                          </div>
                        </div>
                        {isExpanded ? (
                          <ChevronUp className="mt-2 h-5 w-5 text-gray-400" />
                        ) : (
                          <ChevronDown className="mt-2 h-5 w-5 text-gray-400" />
                        )}
                      </div>
                    </button>

                    {isExpanded && (
                      <div className="mt-4 border-t border-gray-100 pt-4">
                        {/* アクションボタン */}
                        <div className="mb-4 flex gap-2">
                          <Button
                            variant="secondary"
                            size="sm"
                            className="flex-1"
                            data-testid={`history-revert-${record.id}`}
                            onClick={(e) => handleRevertToList(record.id, e)}
                            disabled={isProcessing || items.length === 0}
                          >
                            <RotateCcw className="mr-1 h-4 w-4" />
                            リストに戻す
                          </Button>
                          <Button
                            variant="danger"
                            size="sm"
                            data-testid={`history-delete-${record.id}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              setDeleteTargetId(record.id)
                            }}
                            disabled={isProcessing}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>

                        {/* アイテム一覧 */}
                        <ul className="space-y-2">
                          {items.map((item) => (
                            <li
                              key={item.id}
                              className="rounded-lg bg-gray-50 p-3 text-sm"
                            >
                              <div className="flex items-center justify-between">
                                <span className="font-medium text-gray-700">{item.name}</span>
                                {item.quantity > 1 && (
                                  <span className="text-gray-500">
                                    {formatQuantity(item.quantity)}
                                  </span>
                                )}
                              </div>
                              {item.memo && (
                                <p className="selectable mt-0.5 text-xs text-gray-400">{item.memo}</p>
                              )}
                              {item.tagIds.length > 0 && (
                                <div className="mt-1 flex flex-wrap gap-1">
                                  {item.tagIds.map((tagId) => {
                                    const tag = tagMap.get(tagId)
                                    return tag ? (
                                      <Badge key={tagId} variant="default">
                                        {tag.name}
                                      </Badge>
                                    ) : null
                                  })}
                                </div>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </PageContainer>

      {/* 削除確認ダイアログ */}
      <BottomSheet
        isOpen={deleteTargetId !== null}
        onClose={() => setDeleteTargetId(null)}
        title="履歴を削除"
      >
        <div className="space-y-4">
          <p className="text-gray-600">
            この購入履歴を削除しますか？
          </p>
          <p className="text-sm text-red-600">
            履歴に含まれる商品もすべて削除されます。
          </p>
          <div className="flex gap-2 pt-2">
            <Button
              variant="ghost"
              className="flex-1"
              onClick={() => setDeleteTargetId(null)}
              disabled={isProcessing}
            >
              キャンセル
            </Button>
            <Button
              variant="danger"
              className="flex-1"
              data-testid="history-delete-confirm"
              onClick={handleDeleteHistory}
              disabled={isProcessing}
            >
              {isProcessing ? "削除中..." : "削除する"}
            </Button>
          </div>
        </div>
      </BottomSheet>
    </AppLayout>
  )
}
