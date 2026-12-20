"use client"

import { listDetailHref } from "@/lib/routes"
import { GroupSelector } from "@/components/features/groups/GroupSelector"
import { ItemForm } from "@/components/features/items/ItemForm"
import { MemoText } from "@/components/features/items/MemoText"
import { TagFilter } from "@/components/features/tags/TagFilter"
import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { SyncHeaderActions } from "@/components/features/sync/SyncHeaderActions"
import { Badge, BottomSheet, ConfirmDialog, EmptyState, LoadingPage, PageContainer } from "@/components/ui"
import { BulkTagSheet } from "@/components/features/items/BulkTagSheet"
import { LongPressHint } from "@/components/features/items/LongPressHint"
import { MoveGroupSheet, moveTargets } from "@/components/features/items/MoveGroupSheet"
import { AddToListSheet } from "@/components/features/items/AddToListSheet"
import { SelectionActionBar } from "@/components/features/items/SelectionActionBar"
import { useItemSelection } from "@/components/features/items/useItemSelection"
import { useAuth } from "@/contexts/AuthContext"
import { useGroup } from "@/contexts/GroupContext"
import { useToast } from "@/contexts/ToastContext"
import { type ShoppingItem } from "@/lib/db"
import { cn } from "@/lib/utils"
import { formatQuantity } from "@/lib/format"
import { LoginPromotionBanner } from "@/components/features/auth/LoginPromotionBanner"
import { useLongPress } from "@/hooks/useLongPress"
import { useLongPressHint } from "@/hooks/useLongPressHint"
import { Check, ClipboardList, Plus, Search, ShoppingCart, X } from "lucide-react"
import { useRouter } from "next/navigation"
import { useEffect, useState, type ReactNode } from "react"
import { useItems, useTags, useListsWithItems, useGroups, useBulkItemActions, type BulkItem } from "@/hooks/data"

/** 「買いたいもの」の商品のカード。タップと長押し（#256） */
function ItemCardButton({
  selected,
  isSelecting,
  longPressEnabled,
  onClick,
  onLongPress,
  children,
}: {
  selected: boolean
  isSelecting: boolean
  longPressEnabled: boolean
  onClick: () => void
  onLongPress: () => void
  children: ReactNode
}) {
  const longPress = useLongPress(onLongPress, { enabled: longPressEnabled })
  return (
    <button
      type="button"
      onClick={onClick}
      {...longPress}
      aria-pressed={isSelecting ? selected : undefined}
      className={cn(
        "w-full rounded-xl bg-white p-4 shadow-sm text-left",
        "transition-colors hover:bg-gray-50",
        "select-none [-webkit-touch-callout:none]",
        selected && "ring-2 ring-blue-500 bg-blue-50"
      )}
    >
      {children}
    </button>
  )
}

export default function HomePage() {
  const router = useRouter()
  const { user } = useAuth()
  const { selectedGroupId, setSelectedGroupId } = useGroup()
  const { showError, showToast } = useToast()
  const [searchQuery, setSearchQuery] = useState("")
  const [selectedTagId, setSelectedTagId] = useState<string | null>(null)
  const [isSheetOpen, setIsSheetOpen] = useState(false)
  const [editingItem, setEditingItem] = useState<ShoppingItem | null>(null)
  const [showListItems, setShowListItems] = useState(false)
  const [isDeleteConfirmOpen, setIsDeleteConfirmOpen] = useState(false)
  const [isMoveOpen, setIsMoveOpen] = useState(false)
  const [isTagOpen, setIsTagOpen] = useState(false)
  const [isAddToListOpen, setIsAddToListOpen] = useState(false)

  // サーバーファースト対応のhooksを使用
  const { groups, isLoading: isGroupsLoading } = useGroups()
  const { items, isLoading: isItemsLoading } = useItems({ groupId: selectedGroupId, includePurchased: false })
  const { tags, isLoading: isTagsLoading } = useTags({ groupId: selectedGroupId })
  const { lists, listItems, isLoading: isListsLoading } = useListsWithItems({
    groupId: selectedGroupId,
    status: "in_progress",
  })
  const { deleteItems, addTags, moveItems, addToList, canMove, isRunning } = useBulkItemActions()
  const { isDismissed: isHintDismissed, dismiss: dismissHint } = useLongPressHint()

  const isLoading = isItemsLoading || isTagsLoading || isListsLoading || (user && isGroupsLoading)

  // グループ変更時にタグ選択をリセット（選んだ商品は useItemSelection がスコープの変化で外す）
  const handleGroupChange = (groupId: string | undefined) => {
    setSelectedGroupId(groupId)
    setSelectedTagId(null)
  }

  // リストアイテムをリストIDでグループ化
  // サーバーとローカルで型が若干異なるため、共通プロパティのみ使用
  type ListItemBase = {
    id: string
    listId: string
    name: string
    quantity: number
    memo?: string | null
    tagIds: string[] | null
    checked: boolean
  }
  const listItemsByListId = new Map<string, ListItemBase[]>()

  if (lists && listItems) {
    for (const list of lists) {
      const itemsInList = listItems.filter((li) => li.listId === list.id) as ListItemBase[]
      listItemsByListId.set(list.id, itemsInList)
    }
  }

  // タグIDからタグ名を取得するマップ
  const tagMap = new Map(tags?.map((tag) => [tag.id, tag]) ?? [])

  // タグごとのアイテム数をカウント
  const tagItemCounts = new Map<string, number>()
  if (tags && items) {
    for (const tag of tags) {
      const count = items.filter((item) => item.tagIds.includes(tag.id)).length
      tagItemCounts.set(tag.id, count)
    }
  }

  // フィルタリング
  const filteredItems = (items ?? []).filter((item) => {
    const matchesSearch =
      searchQuery === "" ||
      item.name.toLowerCase().includes(searchQuery.toLowerCase())
    const matchesTag =
      selectedTagId === null || item.tagIds.includes(selectedTagId)
    return matchesSearch && matchesTag
  })

  const hasItems = (items?.length ?? 0) > 0
  const hasFilteredItems = filteredItems.length > 0
  const hasLists = (lists?.length ?? 0) > 0
  // カタログにアイテムがないが、リストにアイテムがある場合もコンテンツを表示
  const hasContent = hasItems || hasLists

  const handleOpenAdd = () => {
    setEditingItem(null)
    setIsSheetOpen(true)
  }

  const handleOpenEdit = (item: ShoppingItem) => {
    setEditingItem(item)
    setIsSheetOpen(true)
  }

  const handleCloseSheet = () => {
    setIsSheetOpen(false)
    setEditingItem(null)
  }

  // === 選ぶモード（#256。catalog「商品を選ぶモード」） ===
  const selection = useItemSelection({
    visibleIds: filteredItems.map((item) => item.id),
    scopeKey: selectedGroupId ?? "",
    frozen: isRunning,
  })
  const { isSelecting, clear: clearSelection } = selection
  // 選んだ商品がなくなったら（ほかの端末で消えたなど）、追加先のシートも閉じる。次に選ぶモードに入ったときに開かないように（#293）
  if (!isSelecting && isAddToListOpen) setIsAddToListOpen(false)
  const isOverlayOpen = isSheetOpen || isDeleteConfirmOpen || isMoveOpen || isTagOpen || isAddToListOpen
  const targets = moveTargets(selectedGroupId, groups ?? [])
  const itemById = new Map(filteredItems.map((item) => [item.id, item]))
  const selectedItems: BulkItem[] = selection.selectedIds.flatMap((id) => {
    const item = itemById.get(id)
    return item ? [item] : []
  })

  // Esc で抜ける。シートやダイアログが開いているときは、それを閉じるだけ（それぞれが Esc を聞く）
  useEffect(() => {
    if (!isSelecting || isOverlayOpen || isRunning) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearSelection()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [isSelecting, isOverlayOpen, isRunning, clearSelection])

  const handleItemClick = (item: ShoppingItem) => {
    if (isRunning) return
    if (isSelecting) selection.toggle(item.id)
    else handleOpenEdit(item)
  }

  // 長押しで選ぶモードに入る。選ぶモードではタップと同じく切り替える
  const handleItemLongPress = (item: ShoppingItem) => {
    if (isRunning) return
    dismissHint()
    selection.toggle(item.id)
  }

  const handleConfirmDelete = async () => {
    const result = await deleteItems(selection.selectedIds)
    if (!result) return
    if (result.failed > 0) showError(`${result.failed} 件の商品を削除できませんでした`)
    clearSelection()
  }

  const handleCreateList = () => {
    // カンマはそのまま（itemIds=<A>,<B>）。ID は念のため符号化する
    let query = `itemIds=${selection.selectedIds.map(encodeURIComponent).join(",")}`
    if (selectedGroupId) query += `&groupId=${encodeURIComponent(selectedGroupId)}`
    clearSelection()
    router.push(`/lists/new?${query}`)
  }

  const handleMove = async (targetGroupId: string | undefined) => {
    setIsMoveOpen(false)
    const result = await moveItems(selectedItems, { sourceTags: tags ?? [], targetGroupId })
    if (!result) return
    const failedPhrase = result.failed > 0 ? `${result.failed} 件の商品を移動できませんでした` : null
    // 元を消せなかったものは、やり直すと移動先に 2 つできるので「もう一度」を勧めない
    const leftPhrase =
      result.leftBehind > 0 ? `${result.leftBehind} 件の商品は移動先にできましたが、元の商品を消せませんでした` : null
    if (leftPhrase) {
      showToast({ tone: "error", message: failedPhrase ? `${failedPhrase}。${leftPhrase}` : leftPhrase })
    } else if (failedPhrase) {
      showError(failedPhrase)
    }
    clearSelection()
  }

  // 追加先は表示中のスコープの進行中のリスト（画面の下のリストと同じ順。#293）
  const addToListTargets = (lists ?? []).map((list) => ({
    id: list.id,
    name: list.name,
    itemCount: listItemsByListId.get(list.id)?.length ?? 0,
  }))

  // シートは開いたまま処理し、失敗したら足せた商品だけを外して押し直せるようにする（#293）
  const handleAddToList = async (listId: string) => {
    const result = await addToList(
      listId,
      selectedItems.map((item) => item.id)
    )
    if (!result) return
    if (result.failed) {
      selection.remove(result.done)
      showError("リストに追加できませんでした")
      return
    }
    setIsAddToListOpen(false)
    clearSelection()
  }

  // 処理中は閉じない（失敗したときに押し直せるよう、シートを開いたまま処理する）
  const handleCloseAddToList = () => {
    if (!isRunning) setIsAddToListOpen(false)
  }

  const handleApplyTags = async (tagIds: string[]) => {
    setIsTagOpen(false)
    const result = await addTags(selectedItems, tagIds)
    if (!result) return
    if (result.failed > 0) showError(`${result.failed} 件の商品にタグをつけられませんでした`)
    clearSelection()
  }

  if (isLoading) {
    return (
      <AppLayout>
        <Header title="買いたいもの" rightAction={<SyncHeaderActions />} />
        <PageContainer>
          <LoadingPage />
        </PageContainer>
      </AppLayout>
    )
  }

  return (
    <AppLayout hasFab>
      <Header title="買いたいもの" rightAction={<SyncHeaderActions />} />
      <PageContainer>
        {/* グループ選択（ログイン時のみ、常に表示） */}
        {user && (
          <div className="mb-4">
            <GroupSelector
              selectedGroupId={selectedGroupId}
              groups={groups}
              onGroupChange={handleGroupChange}
            />
          </div>
        )}

        {!hasContent ? (
          <EmptyState
            icon={<ShoppingCart className="h-16 w-16" />}
            title="買いたいものがありません"
            description="右下の+ボタンから追加しましょう"
            data-testid="home-empty-state"
          />
        ) : (
          <div className="space-y-4">
            {/* 検索バー */}
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="検索..."
                data-testid="search-input"
                className={cn(
                  "w-full rounded-lg border-2 border-gray-200 bg-white py-3 pl-10 pr-10",
                  "text-base font-medium text-gray-900",
                  "placeholder:text-gray-400",
                  "focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                )}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600"
                  aria-label="検索をクリア"
                  data-testid="search-clear"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {/* タグフィルター */}
            <TagFilter
              tags={tags}
              selectedTagId={selectedTagId}
              onTagSelect={setSelectedTagId}
              tagItemCounts={tagItemCounts}
            />

            {/* リスト内アイテム表示オプション */}
            {(lists?.length ?? 0) > 0 && (
              <label className="flex items-center gap-2 text-sm text-gray-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showListItems}
                  onChange={(e) => setShowListItems(e.target.checked)}
                  className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                />
                リストに追加済みの商品も表示
              </label>
            )}

            {/* 長押しのヒント（#256） */}
            {hasItems && !isHintDismissed && <LongPressHint onDismiss={dismissHint} />}

            {/* アイテム一覧 */}
            {!hasFilteredItems ? (
              <div className="py-8 text-center">
                <p className="text-base text-gray-500">
                  該当する商品がありません
                </p>
              </div>
            ) : (
              <ul className="space-y-3" data-testid="item-list">
                {filteredItems.map((item) => (
                  <li key={item.id} data-testid={`item-card-${item.id}`}>
                    <ItemCardButton
                      selected={selection.isSelected(item.id)}
                      isSelecting={isSelecting}
                      longPressEnabled={!isRunning}
                      onClick={() => handleItemClick(item)}
                      onLongPress={() => handleItemLongPress(item)}
                    >
                      <div className="flex items-start justify-between gap-3">
                        {isSelecting && (
                          <span
                            className={cn(
                              "mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2",
                              selection.isSelected(item.id) ? "border-blue-600 bg-blue-600 text-white" : "border-gray-300"
                            )}
                            aria-hidden="true"
                          >
                            {selection.isSelected(item.id) && <Check className="h-3 w-3" strokeWidth={3} />}
                          </span>
                        )}
                        <div className="flex-1">
                          <p className="text-lg font-semibold text-gray-900">
                            {item.name}
                          </p>
                          {item.memo && (
                            <MemoText
                              memo={item.memo}
                              className="mt-1 text-sm text-gray-500"
                            />
                          )}
                          {item.tagIds.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1.5">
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
                        </div>
                        {item.quantity > 1 && (
                          <span className="rounded-full bg-gray-100 px-3 py-1 text-sm font-bold text-gray-700">
                            {formatQuantity(item.quantity)}
                          </span>
                        )}
                      </div>
                    </ItemCardButton>
                  </li>
                ))}
              </ul>
            )}

            {/* リスト内アイテム */}
            {showListItems && lists && lists.length > 0 && (
              <div className="border-t border-gray-200 pt-4">
                <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-gray-500">
                  <ClipboardList className="h-4 w-4" />
                  リストに追加済み
                </h2>
                {lists.map((list) => {
                  const itemsInList = listItemsByListId.get(list.id) ?? []
                  const filteredListItems = selectedTagId
                    ? itemsInList.filter((li) => li.tagIds?.includes(selectedTagId))
                    : itemsInList

                  if (filteredListItems.length === 0) return null

                  return (
                    <div key={list.id} className="mb-4">
                      <button
                        type="button"
                        onClick={() => router.push(listDetailHref(list.id))}
                        className="mb-2 flex items-center gap-1 text-sm font-medium text-blue-600 hover:underline"
                      >
                        {list.name}
                        <span className="text-gray-400">({filteredListItems.length})</span>
                      </button>
                      <ul className="space-y-2">
                        {filteredListItems.map((li) => (
                          <li
                            key={li.id}
                            className="rounded-lg bg-gray-100 p-3 opacity-60"
                          >
                            <div className="flex items-center justify-between">
                              <div>
                                <p className="font-medium text-gray-700">
                                  {li.name}
                                  {li.quantity > 1 && (
                                    <span className="ml-1 text-gray-500">
                                      {formatQuantity(li.quantity)}
                                    </span>
                                  )}
                                </p>
                                {li.memo && (
                                  <p className="text-xs text-gray-500">{li.memo}</p>
                                )}
                              </div>
                              {li.checked && (
                                <span className="text-xs text-green-600">カゴ内</span>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
        {/* 選ぶモードのバーで最後の商品が隠れないようにする */}
        {isSelecting && <div className="h-16" aria-hidden="true" />}
      </PageContainer>

      {/* ログイン促進バナー（未ログイン時のみ） */}
      <LoginPromotionBanner />

      {/* FAB（追加ボタン）。選ぶモードでは出さない */}
      {!isSelecting && (
        <button
          type="button"
          onClick={handleOpenAdd}
          className={cn(
            // 下のナビ（下の safe-area を含む）の上（#295）
            "fixed bottom-[calc(var(--bottom-nav-h)+1rem)] right-4 z-20",
            "flex h-14 w-14 items-center justify-center",
            "rounded-full bg-blue-600 text-white shadow-lg",
            "transition-transform hover:scale-105 active:scale-95",
            "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
          )}
          aria-label="商品を追加"
          data-testid="fab-add-item"
        >
          <Plus className="h-6 w-6" strokeWidth={2.5} />
        </button>
      )}

      {/* 選ぶモードの操作（#256） */}
      {isSelecting && (
        <SelectionActionBar
          count={selection.selectedIds.length}
          canMove={canMove && targets.length > 0}
          canAddToList={addToListTargets.length > 0}
          disabled={isRunning}
          onDelete={() => setIsDeleteConfirmOpen(true)}
          onCreateList={handleCreateList}
          onAddToList={() => setIsAddToListOpen(true)}
          onMove={() => setIsMoveOpen(true)}
          onTag={() => setIsTagOpen(true)}
          onCancel={clearSelection}
        />
      )}
      <ConfirmDialog
        isOpen={isDeleteConfirmOpen}
        onClose={() => setIsDeleteConfirmOpen(false)}
        onConfirm={() => void handleConfirmDelete()}
        title="商品を削除"
        message={`選んだ ${selection.selectedIds.length} 件の商品を削除しますか？`}
        confirmLabel="削除する"
        cancelLabel="キャンセル"
        confirmVariant="danger"
      />
      <MoveGroupSheet
        isOpen={isMoveOpen}
        onClose={() => setIsMoveOpen(false)}
        targets={targets}
        disabled={isRunning}
        onSelect={(groupId) => void handleMove(groupId)}
      />
      <AddToListSheet
        isOpen={isAddToListOpen}
        onClose={handleCloseAddToList}
        lists={addToListTargets}
        disabled={isRunning}
        onSelect={(listId) => void handleAddToList(listId)}
      />
      <BulkTagSheet
        isOpen={isTagOpen}
        onClose={() => setIsTagOpen(false)}
        tags={tags ?? []}
        groupId={selectedGroupId}
        disabled={isRunning}
        onApply={(tagIds) => void handleApplyTags(tagIds)}
      />

      {/* 商品の追加・編集のボトムシート */}
      <BottomSheet
        isOpen={isSheetOpen}
        onClose={handleCloseSheet}
        title={editingItem ? "商品を編集" : "商品を追加"}
      >
        <ItemForm
          item={editingItem}
          onClose={handleCloseSheet}
          allowContinue={!editingItem}
          defaultGroupId={selectedGroupId}
        />
      </BottomSheet>
    </AppLayout>
  )
}
