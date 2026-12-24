"use client"

import { REQUEST_LIMITS, TEXT_LIMITS } from "@/shared/schemas/limits"
import { listDetailHref, PAGE_QUERY } from "@/lib/routes"
import { GroupSelector } from "@/components/features/groups/GroupSelector"
import { ItemSelector } from "@/components/features/items/ItemSelector"
import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { Input, LoadingPage, PageContainer } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { useGroup } from "@/contexts/GroupContext"
import { useToast } from "@/contexts/ToastContext"
import { useGroups, useItems, useTags, useListMutations } from "@/hooks/data"
import { useFieldRule } from "@/hooks/useFieldRule"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useState } from "react"

function NewListPageContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const urlGroupId = searchParams.get(PAGE_QUERY.newList.groupId)
  // 初めから選んでおく商品（#256。「買いたいもの」の選ぶモードの itemIds と、前からの itemId）
  // 並びのまま重なりを除き、1 つのリストに入れる件数の上限（REQUEST_LIMITS.itemIds）で切る（#260）
  const initialItemIds = [
    ...new Set(
      [...(searchParams.get(PAGE_QUERY.newList.itemIds) ?? "").split(","), searchParams.get(PAGE_QUERY.newList.itemId) ?? ""]
        .map((id) => id.trim())
        .filter((id) => id !== "")
    ),
  ].slice(0, REQUEST_LIMITS.itemIds)
  const { user } = useAuth()
  const { selectedGroupId: contextGroupId, setSelectedGroupId: setContextGroupId } = useGroup()

  const [listName, setListName] = useState("")
  const listNameRule = useFieldRule("listName")
  const { groups, isLoading: isGroupsLoading, isUnknown: isGroupsUnknown } = useGroups()
  // URLにgroupIdがある場合はそれを使用（"undefined" は個人）、なければContextの値を使用
  const [requestedGroupId, setRequestedGroupId] = useState<string | undefined>(
    urlGroupId === "undefined" ? undefined : (urlGroupId ?? contextGroupId)
  )
  // ゲストと、所属していないグループでは個人にする（作ったリストがどの一覧にも出なくなるため。#388）。
  // 一覧を読み込み中か、取れていない間は、所属していないと決めない
  const canUseGroup =
    !!user && (isGroupsLoading || isGroupsUnknown || groups.some((group) => group.id === requestedGroupId))
  const selectedGroupId = canUseGroup ? requestedGroupId : undefined

  // グループの一覧を一度読み終えるまでは、作る先が決まらないので入力させない（読み直しでは、書きかけの入力を消さない）
  const [hasLoadedGroups, setHasLoadedGroups] = useState(false)
  if (user && !isGroupsLoading && !hasLoadedGroups) setHasLoadedGroups(true)
  const isCheckingGroup = selectedGroupId !== undefined && !hasLoadedGroups

  // グループ変更時にContextも更新
  const setSelectedGroupId = (groupId: string | undefined) => {
    setRequestedGroupId(groupId)
    setContextGroupId(groupId)
  }

  // URLパラメータがある場合、Contextも同期（ゲストのときは GroupContext が個人にする）
  const shouldSyncContext = urlGroupId !== null && !!user && !isGroupsLoading
  useEffect(() => {
    if (shouldSyncContext) setContextGroupId(selectedGroupId)
  }, [shouldSyncContext, selectedGroupId, setContextGroupId])

  // データの読み書きは hooks を使う（ゲストはゲスト DB、ログイン中はユーザー DB と同期）
  const { items, isLoading: isItemsLoading } = useItems({ groupId: selectedGroupId, includePurchased: false })
  const { tags, isLoading: isTagsLoading } = useTags({ groupId: selectedGroupId })
  const { createList, addNewItemToList } = useListMutations()
  const { showError } = useToast()

  const isLoading = isItemsLoading || isTagsLoading || isCheckingGroup

  const handleSubmit = async (data: {
    selectedItemIds: string[]
    newItems: { name: string; quantity: number; memo?: string; tagIds: string[] }[]
  }) => {
    // 書けない名前なら欄に理由を出し、作らない（ItemSelector が失敗の知らせを出し、選んだ商品は残る。#299）
    const name = listName.trim() || "買い物リスト"
    if (!listNameRule.check(name)) throw new Error("リスト名が決まりに合いません")

    // リストを作成（itemIdsを渡すと自動的にアイテムが追加される）
    const list = await createList({
      name,
      groupId: selectedGroupId,
      itemIds: data.selectedItemIds,
    })

    // カタログアイテムは削除しない - リストから外した時に戻れるようにする

    // 新しい商品は、移る前にここで入れる（詳細の画面に引き継ぐために名前とメモを平文で端末に置かない。#299）
    const listId = list?.id ?? ""
    let added = 0
    try {
      for (const item of data.newItems) {
        await addNewItemToList({ listId, ...item })
        added += 1
      }
    } catch (error) {
      // リストはできているので、作り直させずに詳細へ移り、足りない分をそこで足してもらう
      console.error("Failed to add new items:", error)
      const rest = data.newItems.slice(added).map((item) => item.name)
      showError(`リストに入れられなかった商品があります: ${rest.join("、")}`)
    }

    router.push(listDetailHref(listId))
  }

  if (isLoading) {
    return (
      <AppLayout showBottomNav={false}>
        <Header title="リスト作成" showBackButton backHref="/lists" />
        <PageContainer>
          <LoadingPage />
        </PageContainer>
      </AppLayout>
    )
  }

  return (
    <AppLayout showBottomNav={false}>
      <Header title="リスト作成" showBackButton backHref="/lists" />
      <PageContainer>
        <div className="space-y-6">
          {/* グループ選択（ログイン時のみ） */}
          {user && (
            <GroupSelector
              selectedGroupId={selectedGroupId}
              groups={groups}
              onGroupChange={setSelectedGroupId}
              label="共有先グループ"
              size="md"
            />
          )}

          {/* リスト名 */}
          <Input
            label="リスト名（任意）"
            name="listName"
            value={listName}
            maxLength={TEXT_LIMITS.listName}
            onChange={(e) => {
              setListName(e.target.value)
              listNameRule.clear()
            }}
            error={listNameRule.error ?? undefined}
            placeholder="例: スーパーで買い物"
            data-testid="list-name-input"
          />

          {/* アイテム選択 */}
          <div data-testid="item-selector">
          <ItemSelector
            existingItems={items ?? []}
            tags={tags ?? []}
            groupId={selectedGroupId}
            onSubmit={handleSubmit}
            submitLabel="リストを作成"
            submittingLabel="作成中..."
            failurePhrase="リストを作成できませんでした"
            emptySubmitLabel="空のリストを作成"
            initialSelectedIds={initialItemIds}
          />
          </div>
        </div>
      </PageContainer>
    </AppLayout>
  )
}

export default function NewListPage() {
  return (
    <Suspense
      fallback={
        <AppLayout showBottomNav={false}>
          <Header title="リスト作成" showBackButton backHref="/lists" />
          <PageContainer>
            <LoadingPage />
          </PageContainer>
        </AppLayout>
      }
    >
      <NewListPageContent />
    </Suspense>
  )
}
