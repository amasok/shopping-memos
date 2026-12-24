"use client"

import { TEXT_LIMITS } from "@/shared/schemas/limits"
import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { headerIconButtonClass, headerShellClass } from "@/components/layouts/headerStyles"
import { AccountDeletionBanner } from "@/components/features/account/AccountDeletionBanner"
import { ConnectionBanner } from "@/components/features/sync/ConnectionBanner"
import { ItemSelector, type NewItemInput } from "@/components/features/items/ItemSelector"
import { MemoText } from "@/components/features/items/MemoText"
import { PartialSubmitError } from "@/components/features/items/partialSubmit"
import { BottomSheet, Button, Checkbox, FieldError, LoadingPage, PageContainer, SwipeToRemove } from "@/components/ui"
import { completedHistoryHref, PAGE_QUERY } from "@/lib/routes"
import { cn } from "@/lib/utils"
import { withQuantity } from "@/lib/format"
import { useToast } from "@/contexts/ToastContext"
import { useList, useItems, useTags, useListMutations } from "@/hooks/data"
import { useFieldRule } from "@/hooks/useFieldRule"
import { submitInOrder } from "@/lib/submitInOrder"
import {
  ArrowLeft,
  CheckCircle,
  MoreVertical,
  Pencil,
  Plus,
  ShoppingCart,
  Trash2,
  Undo2,
} from "lucide-react"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useRef, useState } from "react"
import { usePendingRemoval } from "./usePendingRemoval"

export default function ShoppingListPage() {
  // useSearchParams は Suspense が必要（静的ルートとしてプリキャッシュするため）
  return (
    <Suspense fallback={<LoadingPage />}>
      <ShoppingListContent />
    </Suspense>
  )
}

function ShoppingListContent() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const listId = searchParams.get(PAGE_QUERY.listDetail.id) ?? ""

  // id が無い URL は一覧へ戻す
  useEffect(() => {
    if (!listId) router.replace("/lists")
  }, [listId, router])
  const [isCompleting, setIsCompleting] = useState(false)
  const [isAddSheetOpen, setIsAddSheetOpen] = useState(false)
  const [isEditingName, setIsEditingName] = useState(false)
  const [editName, setEditName] = useState("")
  // 書けないリスト名の理由（#299）
  const nameRule = useFieldRule("listName")
  const [showMenu, setShowMenu] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  // メニューの「リストを削除」のダイアログ（#191）。開くたびに「リストだけ削除」に戻す
  const [deleteItemHandling, setDeleteItemHandling] = useState<"return" | "delete">("return")
  // リストの削除の途中と失敗。上のダイアログと、下のチェック 0 件のダイアログで共通（同時には開かない）
  const [isDeletingList, setIsDeletingList] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  // チェック 0 件で完了を押したときの確認ダイアログ（179b）
  const [showNoCheckedConfirm, setShowNoCheckedConfirm] = useState(false)
  // 完了の失敗（ほかの端末でチェックが外れていた場合など）
  const [completeError, setCompleteError] = useState<string | null>(null)

  // データの読み書きは hooks を使う（ゲストはゲスト DB、ログイン中はユーザー DB と同期）
  const { list, items: listItems, isLoading: isListLoading } = useList({ listId })

  // リストのgroupIdを取得（null → undefined に変換）
  const listGroupId = list?.groupId ?? undefined

  // 買いたいもの一覧（リストに追加するため）- 未購入のみ、リストと同じグループのみ
  const { items, isLoading: isItemsLoading } = useItems({ groupId: listGroupId, includePurchased: false })
  // タグ一覧（リストと同じグループ）
  const { tags, isLoading: isTagsLoading } = useTags({ groupId: listGroupId })

  // ミューテーション
  const { checkItem, addItemToList, addNewItemToList, updateList, ...mutations } = useListMutations()
  const { showError } = useToast()

  // 外す（#257）。画面の移動・削除・完了は、待っている「外す」を書いてから実行するよう、runAfterRemovals からだけ使う
  const { hiddenIds, remove: handleRemove, runAfterRemovals } = usePendingRemoval({
    removeItem: mutations.removeItemFromList,
    actions: {
      deleteList: mutations.deleteList,
      finishShopping: mutations.finishShopping,
      goTo: (href: string) => router.push(href),
    },
  })

  const isLoading = isListLoading || isItemsLoading || isTagsLoading

  // リスト名編集の初期化（listが変わった時のみ同期）
  const [prevListName, setPrevListName] = useState<string | undefined>(undefined)
  if (list && !isEditingName && list.name !== prevListName) {
    setPrevListName(list.name)
    setEditName(list.name)
  }

  // 外した商品は、書き込みを待っている間も一覧と件数から除く
  const visibleItems = (listItems ?? []).filter((item) => !hiddenIds.has(item.id))
  const uncheckedItems = visibleItems.filter((item) => !item.checked)
  const checkedItems = visibleItems.filter((item) => item.checked)
  const progress =
    visibleItems.length > 0
      ? (checkedItems.length / visibleItems.length) * 100
      : 0
  const allChecked = uncheckedItems.length === 0 && visibleItems.length > 0
  const hasItems = visibleItems.length > 0

  const handleToggle = async (id: string, checked: boolean) => {
    try {
      await checkItem(id, !checked)
    } catch (error) {
      console.error("Failed to toggle item:", error)
      showError("チェックを変更できませんでした")
    }
  }

  const handleBack = () => runAfterRemovals(({ goTo }) => goTo("/lists"))

  const handleSaveName = async () => {
    if (!editName.trim()) return
    if (!nameRule.check(editName.trim())) return
    try {
      await updateList({ id: listId, name: editName.trim() })
    } catch (error) {
      // 入力欄は残し、押し直せるようにする
      console.error("Failed to update list name:", error)
      showError("保存できませんでした")
      return
    }
    setIsEditingName(false)
  }

  // 商品の件数を正しく出すため、待っている「外す」を先に書く
  const openDeleteConfirm = () =>
    runAfterRemovals(() => {
      setDeleteItemHandling("return")
      setDeleteError(null)
      setShowDeleteConfirm(true)
    })

  // リストの削除。メニュー（#191）と、チェック 0 件の完了（179b。履歴は作らない）の両方のダイアログから呼ぶ。
  // deleteCatalogItems なら、リストと同じ名前の未購入の商品も消す
  const handleDeleteList = async (deleteCatalogItems: boolean) => {
    setIsDeletingList(true)
    setDeleteError(null)
    try {
      await runAfterRemovals(async ({ deleteList, goTo }) => {
        await deleteList(listId, { deleteCatalogItems })
        goTo("/lists")
      })
    } catch (error) {
      console.error("Failed to delete list:", error)
      setDeleteError("リストを削除できませんでした。もう一度お試しください")
      setIsDeletingList(false)
    }
  }

  // 完了の二度押しを止める（状態の更新を待たずに効かせるため ref で持つ）
  const completingRef = useRef(false)

  const handleComplete = async () => {
    if (completingRef.current) return
    completingRef.current = true
    setIsCompleting(true)
    const stop = () => {
      completingRef.current = false
      setIsCompleting(false)
    }
    await runAfterRemovals(async ({ finishShopping, goTo }, allRemoved) => {
      // 書けなかった「外す」があれば、隠した商品が履歴に入らないよう完了しない
      if (!allRemoved) {
        stop()
        return
      }
      // チェック 0 件なら完了せず、リストの削除方法を選ばせる（179b「チェック 0 件の完了」）
      if (checkedItems.length === 0) {
        stop()
        setDeleteError(null)
        setShowNoCheckedConfirm(true)
        return
      }
      setCompleteError(null)
      try {
        await finishShopping(listId, list?.name)
        // 「元に戻す」の知らせは履歴の画面が出す（この画面は移ると無くなるため。#262）
        goTo(completedHistoryHref(listId))
      } catch (error) {
        console.error("Failed to complete shopping:", error)
        setCompleteError(error instanceof Error ? error.message : "")
        stop()
      }
    })
  }

  const handleAddItems = async (data: {
    selectedItemIds: string[]
    newItems: NewItemInput[]
  }) => {
    // 途中で失敗したときに、済んだ分を ItemSelector に返す（#259）
    // 既存アイテムをリストに追加（スナップショットを作成）
    // カタログアイテムは削除しない - リストから外した時に戻れるようにする
    const added = await submitInOrder(data.selectedItemIds, (itemId) => addItemToList({ listId, itemId }))
    if (added.failed) throw new PartialSubmitError(added.done, 0, added.error)
    const doneItemIds = added.done
    let doneNewItemCount = 0
    try {
      // 新規アイテムをリストに追加
      for (const item of data.newItems) {
        await addNewItemToList({
          listId,
          name: item.name,
          quantity: item.quantity,
          memo: item.memo,
          tagIds: item.tagIds,
        })
        doneNewItemCount += 1
      }
    } catch (error) {
      throw new PartialSubmitError(doneItemIds, doneNewItemCount, error)
    }

    setIsAddSheetOpen(false)
  }

  // 自分で消したときと、id のない URL では、一覧に移るまで「見つかりません」を挟まない（#388）
  const isLeaving = !list && (!listId || isDeletingList)

  if (isLoading || isLeaving) {
    return (
      <AppLayout showBottomNav={false}>
        <Header title="買い物中" showBackButton backHref="/lists" />
        <PageContainer>
          <LoadingPage />
        </PageContainer>
      </AppLayout>
    )
  }

  if (!list) {
    return (
      <AppLayout showBottomNav={false}>
        <Header title="買い物中" showBackButton backHref="/lists" />
        <PageContainer>
          <div className="py-8 text-center">
            <p className="text-base text-gray-500">リストが見つかりません</p>
          </div>
        </PageContainer>
      </AppLayout>
    )
  }

  return (
    <AppLayout showBottomNav={false} hasFab hasBottomBar={hasItems}>
      {/* カスタムヘッダー（編集可能） */}
      <header className={headerShellClass}>
        <div className="mx-auto flex h-14 max-w-lg items-center justify-between px-2">
          <button
            type="button"
            onClick={handleBack}
            className={headerIconButtonClass}
            aria-label="戻る"
            data-testid="back-button"
          >
            <ArrowLeft className="h-5 w-5" strokeWidth={2.5} />
          </button>

          {isEditingName ? (
            <div className="flex flex-1 items-center gap-2 px-2">
              <input
                type="text"
                value={editName}
                maxLength={TEXT_LIMITS.listName}
                onChange={(e) => {
                  setEditName(e.target.value)
                  nameRule.clear()
                }}
                autoFocus
                data-testid="list-name-input"
                {...nameRule.inputProps}
                className={cn(
                  "min-w-0 flex-1 rounded-lg border-2 border-blue-500 bg-white px-3 py-1.5",
                  "text-base font-semibold text-gray-900",
                  "focus:outline-none aria-invalid:border-red-500"
                )}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    handleSaveName()
                  }
                  if (e.key === "Escape") {
                    setIsEditingName(false)
                    setEditName(list.name)
                    nameRule.clear()
                  }
                }}
              />
              <Button size="sm" onClick={handleSaveName} data-testid="list-name-save">
                保存
              </Button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setIsEditingName(true)}
              className="flex min-w-0 items-center gap-1 rounded-lg px-1 text-lg font-semibold text-white active:bg-white/20"
              data-testid="list-name"
            >
              <span className="truncate">{list.name || "買い物中"}</span>
              <Pencil className="h-4 w-4 shrink-0 text-white/80" />
            </button>
          )}

          <div className="relative">
            <button
              type="button"
              onClick={() => setShowMenu(!showMenu)}
              className={headerIconButtonClass}
              aria-label="メニュー"
              data-testid="list-menu-button"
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
                  <button
                    type="button"
                    onClick={() => {
                      setShowMenu(false)
                      void openDeleteConfirm()
                    }}
                    className="flex w-full items-center gap-2 px-4 py-2 text-sm text-red-600 hover:bg-red-50"
                    data-testid="list-delete-menu"
                  >
                    <Trash2 className="h-4 w-4" />
                    リストを削除
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
        <FieldError id={nameRule.errorId} message={nameRule.error} className="mt-0 bg-red-50 px-4 py-2 text-center text-red-700" />
        {/* バーの下にオフラインの知らせ（#62 O9）と、退会の申し込みの知らせ（#360） */}
        <ConnectionBanner />
        <AccountDeletionBanner />
      </header>

      {/* プログレスバー */}
      <div className="border-b border-gray-200 bg-white px-4 py-3" data-testid="progress-bar">
        <div className="mx-auto max-w-lg">
          <div className="mb-1 flex items-center justify-between text-sm">
            <span className="font-medium text-gray-700">カゴに入れた</span>
            <span className="font-semibold text-gray-900">
              {checkedItems.length}/{visibleItems.length}
            </span>
          </div>
          {/* 色と長さだけでなく、支援技術にも件数を伝える（#264）。0 件では max が min と同じになるので役割を付けない */}
          <div
            className="h-2 overflow-hidden rounded-full bg-gray-200"
            {...(visibleItems.length > 0 && {
              role: "progressbar",
              "aria-label": "カゴに入れた",
              "aria-valuemin": 0,
              "aria-valuemax": visibleItems.length,
              "aria-valuenow": checkedItems.length,
              "aria-valuetext": `${visibleItems.length} 件中 ${checkedItems.length} 件`,
            })}
          >
            <div
              className="h-full bg-blue-600 transition-all duration-300"
              style={{ width: `${progress}%` }}
              data-testid="progress-fill"
            />
          </div>
        </div>
      </div>

      <PageContainer>
        <div className="space-y-6">
          {/* 未チェックのアイテム */}
          {uncheckedItems.length > 0 && (
            <section data-testid="unchecked-section">
              <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-gray-500">
                <ShoppingCart className="h-4 w-4" />
                買うもの
              </h2>
              <ul className="space-y-2" data-testid="unchecked-list">
                {uncheckedItems.map((item) => (
                  <li key={item.id} className="rounded-lg shadow-sm overflow-hidden">
                    <SwipeToRemove
                      onRemove={() => handleRemove(item)}
                      removeLabel="外す"
                    >
                      <div className="flex items-center gap-2 bg-white p-4">
                        <div className="flex-1">
                          <Checkbox
                            checked={item.checked}
                            onChange={() => handleToggle(item.id, item.checked)}
                            label={withQuantity(item.name, item.quantity)}
                          />
                          {item.memo && (
                            <div className="selectable ml-7 mt-1">
                              <MemoText
                                memo={item.memo}
                                className="text-sm text-gray-500"
                              />
                            </div>
                          )}
                        </div>
                        <RemoveButton name={item.name} onClick={() => handleRemove(item)} />
                      </div>
                    </SwipeToRemove>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* チェック済みのアイテム */}
          {checkedItems.length > 0 && (
            <section data-testid="checked-section">
              <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-gray-500">
                <CheckCircle className="h-4 w-4" />
                カゴに入れた
              </h2>
              <ul className="space-y-2" data-testid="checked-list">
                {checkedItems.map((item) => (
                  <li key={item.id} className="rounded-lg overflow-hidden">
                    <SwipeToRemove
                      onRemove={() => handleRemove(item)}
                      removeLabel="外す"
                    >
                      <div className="flex items-center gap-2 bg-white/50 p-4">
                        <div className="flex-1">
                          <Checkbox
                            checked={item.checked}
                            onChange={() => handleToggle(item.id, item.checked)}
                            strikethrough
                            label={withQuantity(item.name, item.quantity)}
                          />
                          {item.memo && (
                            <div className="selectable ml-7 mt-1">
                              <MemoText
                                memo={item.memo}
                                className="text-sm text-gray-400 line-through"
                                checked
                              />
                            </div>
                          )}
                        </div>
                        <RemoveButton name={item.name} onClick={() => handleRemove(item)} />
                      </div>
                    </SwipeToRemove>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* 商品がない場合 */}
          {!hasItems && (
            <div className="py-8 text-center">
              <p className="text-base text-gray-500">商品がありません</p>
              <p className="mt-2 text-sm text-gray-400">
                下の「+」ボタンから追加できます
              </p>
              {/* 最後の商品を外してもダイアログは出さず、ここから消せるようにする（#257） */}
              <Button
                variant="ghost"
                className="mt-4 text-red-600"
                onClick={openDeleteConfirm}
                data-testid="empty-list-delete-button"
              >
                <Trash2 className="mr-1 h-4 w-4" aria-hidden="true" />
                リストを削除
              </Button>
            </div>
          )}

          {allChecked && (
            <div
              className={cn(
                "rounded-xl bg-green-50 p-4 text-center",
                "border-2 border-green-200"
              )}
              data-testid="all-checked-message"
            >
              <CheckCircle className="mx-auto mb-2 h-12 w-12 text-green-600" />
              <p className="font-semibold text-green-800">
                すべてカゴに入れました！
              </p>
            </div>
          )}

          {completeError !== null && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"
              data-testid="complete-error"
            >
              <p className="font-medium">購入完了にできませんでした</p>
              {completeError && <p className="mt-1">{completeError}</p>}
            </div>
          )}
        </div>
      </PageContainer>

      {/* 購入完了のバー（#262）。画面の下に固定し、全部でも一部でも同じボタン 1 つ */}
      {hasItems && (
        <div
          className="fixed inset-x-0 bottom-0 z-20 border-t border-gray-200 bg-white px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
          data-testid="complete-bar"
        >
          <div className="mx-auto max-w-lg">
            {uncheckedItems.length > 0 && checkedItems.length > 0 && (
              <p
                className="mb-2 text-center text-sm text-gray-600"
                data-testid="complete-unchecked-note"
              >
                未チェックの {uncheckedItems.length} 件は「買いたいもの」に戻ります
              </p>
            )}
            <Button
              className="w-full"
              onClick={handleComplete}
              disabled={isCompleting}
              data-testid="complete-button"
            >
              {isCompleting ? "処理中..." : `購入完了 (${checkedItems.length}件)`}
            </Button>
          </div>
        </div>
      )}

      {/* アイテム追加ボタン（FAB）。購入完了のバーがあるときはその上に置く */}
      <button
        type="button"
        onClick={() => setIsAddSheetOpen(true)}
        data-testid="fab-add-item"
        className={cn(
          "fixed right-4 z-20",
          hasItems
            ? "bottom-[calc(7rem+env(safe-area-inset-bottom))]"
            : "bottom-[calc(1.5rem+env(safe-area-inset-bottom))]",
          "flex h-14 w-14 items-center justify-center",
          "rounded-full bg-blue-600 text-white shadow-lg",
          "transition-transform hover:scale-105 active:scale-95",
          "focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
        )}
        aria-label="商品を追加"
      >
        <Plus className="h-6 w-6" strokeWidth={2.5} />
      </button>

      {/* 商品の追加のボトムシート */}
      <BottomSheet
        isOpen={isAddSheetOpen}
        onClose={() => setIsAddSheetOpen(false)}
        title="商品を追加"
      >
        <ItemSelector
          existingItems={items ?? []}
          tags={tags ?? []}
          groupId={listGroupId}
          onSubmit={handleAddItems}
          submitLabel="追加"
          submittingLabel="追加中..."
          showCancel
          onCancel={() => setIsAddSheetOpen(false)}
        />
      </BottomSheet>

      {/* リスト削除確認ダイアログ（#191。言葉は 179b のチェック 0 件のダイアログにそろえる） */}
      <BottomSheet
        isOpen={showDeleteConfirm}
        onClose={() => {
          if (!isDeletingList) setShowDeleteConfirm(false)
        }}
        title="リストを削除"
      >
        <div className="space-y-4" data-testid="list-delete-dialog">
          <p className="text-gray-600">
            このリストを削除しますか？
          </p>

          {visibleItems.length > 0 && (
            <div className="space-y-2">
              <p className="text-sm font-medium text-gray-900">
                リストの商品（{visibleItems.length}件）はどうしますか？
              </p>
              <div className="space-y-2">
                <label className="flex items-center gap-2 rounded-lg border-2 p-3 cursor-pointer hover:bg-gray-50">
                  <input
                    type="radio"
                    name="itemHandling"
                    value="return"
                    checked={deleteItemHandling === "return"}
                    onChange={() => setDeleteItemHandling("return")}
                    disabled={isDeletingList}
                    className="h-4 w-4 text-blue-600"
                    data-testid="list-delete-option-list-only"
                  />
                  <div>
                    <span className="font-medium text-gray-900">リストだけ削除して商品は元に戻す</span>
                    <p className="text-xs text-gray-500">買いたいものの一覧に戻ります</p>
                  </div>
                </label>
                <label className="flex items-center gap-2 rounded-lg border-2 p-3 cursor-pointer hover:bg-gray-50">
                  <input
                    type="radio"
                    name="itemHandling"
                    value="delete"
                    checked={deleteItemHandling === "delete"}
                    onChange={() => setDeleteItemHandling("delete")}
                    disabled={isDeletingList}
                    className="h-4 w-4 text-blue-600"
                    data-testid="list-delete-option-with-items"
                  />
                  <div>
                    <span className="font-medium text-gray-900">リストの商品ごと削除</span>
                    <p className="text-xs text-gray-500">同じ名前のまだ買っていない商品も削除します。買った商品と履歴は残ります</p>
                  </div>
                </label>
              </div>
            </div>
          )}

          {deleteError && (
            <p role="alert" className="text-sm text-red-700" data-testid="list-delete-error">
              {deleteError}
            </p>
          )}

          <div className="flex gap-2 pt-2">
            <Button
              variant="ghost"
              className="flex-1"
              onClick={() => setShowDeleteConfirm(false)}
              disabled={isDeletingList}
              data-testid="list-delete-cancel"
            >
              キャンセル
            </Button>
            <Button
              variant="danger"
              className="flex-1"
              onClick={() => handleDeleteList(deleteItemHandling === "delete")}
              disabled={isDeletingList}
              data-testid="list-delete-confirm"
            >
              削除する
            </Button>
          </div>
        </div>
      </BottomSheet>

      {/* チェック 0 件の完了の確認ダイアログ（179b。文言はユーザーの承認どおり 2026-11-18） */}
      <BottomSheet
        isOpen={showNoCheckedConfirm}
        onClose={() => setShowNoCheckedConfirm(false)}
        title="カゴに入れたものがありません"
      >
        <div className="space-y-4" data-testid="no-checked-dialog">
          <p className="text-gray-600">
            履歴は作らずに、このリストを削除します。リストの商品はどうしますか？
          </p>
          {deleteError && (
            <p role="alert" className="text-sm text-red-700" data-testid="no-checked-error">
              {deleteError}
            </p>
          )}
          <div className="space-y-2">
            <Button
              variant="danger"
              className="w-full"
              onClick={() => handleDeleteList(true)}
              disabled={isDeletingList}
              data-testid="no-checked-delete-with-items"
            >
              リストの商品ごと削除
            </Button>
            <Button
              variant="secondary"
              className="w-full"
              onClick={() => handleDeleteList(false)}
              disabled={isDeletingList}
              data-testid="no-checked-delete-list-only"
            >
              リストだけ削除して商品は元に戻す
            </Button>
            <Button
              variant="ghost"
              className="w-full"
              onClick={() => setShowNoCheckedConfirm(false)}
              disabled={isDeletingList}
              data-testid="no-checked-cancel"
            >
              キャンセル
            </Button>
          </div>
        </div>
      </BottomSheet>

    </AppLayout>
  )
}

/** 行の「外す」ボタン（#257）。スワイプ以外でも、マウス・キーボードで外せる */
function RemoveButton({ name, onClick }: { name: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`「${name}」をリストから外す`}
      data-testid="remove-item-button"
      className={cn(
        "flex shrink-0 items-center gap-1 rounded-md px-2 py-1.5 text-sm text-gray-500",
        "hover:bg-gray-100 hover:text-gray-700",
        "focus:outline-none focus:ring-2 focus:ring-blue-500"
      )}
    >
      <Undo2 className="h-4 w-4" aria-hidden="true" />
      外す
    </button>
  )
}
