"use client"

import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useRef, useState } from "react"
import { GroupSelector } from "@/components/features/groups/GroupSelector"
import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { Button, Input, LoadingPage, PageContainer } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { useGroup } from "@/contexts/GroupContext"
import { useToast } from "@/contexts/ToastContext"
import { useAddTargets, useGroups, useListMutations } from "@/hooks/data"
import { useFieldRule } from "@/hooks/useFieldRule"
import { ListNotOpenError } from "@/infrastructure/local/shoppingRepository"
import { listDetailHref, PAGE_QUERY } from "@/lib/routes"
import { parsePastedItems, withoutCutLine, type PastedItems } from "@/modules/shopping/domain/services/pastedItems"
import { PASTE_LIMITS, TEXT_LIMITS } from "@/shared/schemas/limits"
import { clipPastedText, type ClippedText } from "@/shared/schemas/pasteLimits"
import { PastedRows } from "./PastedRows"
import { TargetPicker } from "./TargetPicker"
import { useSharedText } from "./useSharedText"
import { NEW_LIST, useTargetChoice } from "./useTargetChoice"

const DEFAULT_LIST_NAME = "買い物リスト"

/** 並べた結果。rows が空なら、貼り付けの欄を出したままにする */
interface Parsed extends PastedItems {
  isClipped: boolean
}

/**
 * まとめて追加（#493。openspec の shopping・share-in）。貼り付けた文か「共有」で受け取った文を、1 行を 1 つの商品として並べ、
 * 選んだ行をリストに入れる。「追加」を押すまで、何も書かない。文は画面の状態にだけ持つ（URL・端末の保存場所・記録に残さない）
 */
function PastePageContent() {
  const router = useRouter()
  const isShared = useSearchParams().get(PAGE_QUERY.paste.from) === "share"
  const { user } = useAuth()
  const { selectedGroupId, setSelectedGroupId } = useGroup()
  const { groups, isLoading: isGroupsLoading, isUnknown: isGroupsUnknown } = useGroups()
  const { addNamesToList } = useListMutations()
  const { showToast, showError } = useToast()

  const [text, setText] = useState("")
  const [parsed, setParsed] = useState<Parsed | null>(null)
  const [isEditing, setIsEditing] = useState(true)
  const [shareResult, setShareResult] = useState<"received" | "missed" | null>(null)

  /** 利用者が自分で変えた行の選択（追加先を変えても保つ） */
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(new Map())

  /** 1 行ずつ並べる。並べる行がなければ、欄のままにする */
  const show = (clipped: ClippedText) => {
    const items = parsePastedItems(clipped)
    setParsed({ ...items, isClipped: clipped.isClipped })
    setIsEditing(items.rows.length === 0)
    setOverrides(new Map())
  }

  const isAsking = useSharedText(isShared, (shared) => {
    setShareResult(shared ? "received" : "missed")
    if (!shared) return
    setText(withoutCutLine(shared))
    show(shared)
  })

  // 所属していないグループには書かない（どの一覧にも出なくなるため。リストの作成画面と同じ。#388）。
  // 一覧を読み終えるまでは、所属していないと決めず、追加もさせない
  const isCheckingGroup = !!user && selectedGroupId !== undefined && isGroupsLoading
  const canUseGroup = isCheckingGroup || isGroupsUnknown || groups.some((group) => group.id === selectedGroupId)
  const groupId = user && canUseGroup ? selectedGroupId : undefined

  const targets = useAddTargets({ groupId })
  const isTargetsLoading = targets.isLoading || isCheckingGroup
  const isReviewing = !isAsking && !isEditing && parsed !== null
  /** 利用者がこの画面で最後に選んだグループ（個人は undefined）。まだ選んでいなければ null */
  const [pickedGroup, setPickedGroup] = useState<{ id: string | undefined } | null>(null)
  const [target, setTarget] = useTargetChoice(
    { ...targets, isLoading: isTargetsLoading },
    { isActive: isReviewing, isScopePicked: pickedGroup !== null && pickedGroup.id === groupId }
  )
  const isNewList = target === NEW_LIST
  const namesInTarget = target !== null && !isNewList ? targets.namesIn(target) : null

  const [listName, setListName] = useState("")
  const listNameRule = useFieldRule("listName")

  /** 追加している行。書き終わって画面が移るまで持ち、もう一度押せないようにする */
  const [adding, setAdding] = useState<ReadonlySet<string> | null>(null)
  // 描画を待たずに、続けて押したのを止める
  const isAddingRef = useRef(false)

  const selectable = (parsed?.rows ?? []).filter((row) => row.error === null).map((row) => row.name)
  // 追加した直後に「リストにあります」へ変わって見えないよう、追加している間は押したときのまま出す
  const selected = adding ?? new Set(selectable.filter((name) => overrides.get(name) ?? !namesInTarget?.has(name)))
  const isTargetReady = targets.isWritable && !isCheckingGroup && target !== null && (isNewList || namesInTarget !== null)
  const canAdd = isTargetReady && selected.size > 0 && adding === null

  const handleAdd = async () => {
    if (!canAdd || isAddingRef.current) return
    const newListName = listName.trim() || DEFAULT_LIST_NAME
    if (isNewList && !listNameRule.check(newListName)) return
    isAddingRef.current = true
    setAdding(selected)
    try {
      const { listId } = await addNamesToList({
        names: [...selected],
        groupId,
        target: isNewList ? { newListName } : { listId: target },
      })
      // 戻る操作でこの画面に戻らないようにする
      router.replace(listDetailHref(listId))
    } catch (error) {
      isAddingRef.current = false
      setAdding(null)
      // 商品の名前が入らないよう、エラーの種類だけを残す
      console.error("Failed to add pasted items:", error instanceof Error ? error.name : "unknown")
      if (error instanceof ListNotOpenError) showToast({ message: error.message, tone: "error" })
      else showError("リストに追加できませんでした")
    }
  }

  if (isAsking) return <LoadingPage />

  const notices = (
    <>
      {shareResult === "received" && (
        <p className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900" data-testid="paste-shared-notice">
          ほかのアプリやサイトから受け取った文です。確かめてから追加してください
        </p>
      )}
      {parsed?.isClipped && (
        <p role="status" className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">
          文が長いため、途中までを並べています
        </p>
      )}
      {parsed?.hasMoreRows && (
        <p role="status" className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {PASTE_LIMITS.rows} 行までです。残りは分けて追加してください
        </p>
      )}
    </>
  )

  if (!isReviewing) {
    const hasNoRows = parsed?.rows.length === 0
    return (
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault()
          show(clipPastedText(text))
        }}
      >
        {shareResult === "missed" && (
          <p role="alert" className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">
            共有された文を受け取れませんでした。もう一度共有するか、ここに貼り付けてください
          </p>
        )}
        {notices}
        <div>
          <label htmlFor="paste-text" className="mb-2 block text-base font-semibold text-gray-900">
            買うもの（1 行に 1 つ）
          </label>
          <textarea
            id="paste-text"
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              setParsed(null)
            }}
            rows={10}
            placeholder={"例:\n牛乳\n卵\nパン"}
            autoComplete="off"
            aria-invalid={hasNoRows || undefined}
            aria-describedby={hasNoRows ? "paste-text-error" : undefined}
            className="w-full rounded-lg border-2 border-gray-300 bg-white px-4 py-3 text-base text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            data-testid="paste-text"
          />
          {hasNoRows && (
            <p id="paste-text-error" role="alert" className="mt-1.5 text-sm font-medium text-red-600">
              追加できる行がありません
            </p>
          )}
        </div>
        <Button type="submit" className="w-full" data-testid="paste-parse">
          1 行ずつ並べる
        </Button>
      </form>
    )
  }

  return (
    <>
      <fieldset disabled={adding !== null} className="min-w-0 space-y-6">
        <div className="space-y-3 empty:hidden">{notices}</div>
        {user && (
          <GroupSelector
            selectedGroupId={groupId}
            groups={groups}
            onGroupChange={(id) => {
              setPickedGroup({ id })
              setSelectedGroupId(id)
            }}
            label="共有先グループ"
            size="md"
          />
        )}
        <TargetPicker
          targets={{ ...targets, isLoading: isTargetsLoading }}
          value={target}
          onChange={setTarget}
          newListField={
            <Input
              label="リスト名（任意）"
              name="listName"
              value={listName}
              maxLength={TEXT_LIMITS.listName}
              onChange={(event) => {
                setListName(event.target.value)
                listNameRule.clear()
              }}
              error={listNameRule.error ?? undefined}
              placeholder={DEFAULT_LIST_NAME}
              data-testid="paste-list-name"
            />
          }
        />
        <section>
          <div className="mb-2 flex items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-gray-900">追加する商品</h2>
            <Button variant="ghost" size="sm" onClick={() => setIsEditing(true)} data-testid="paste-edit">
              文を直す
            </Button>
          </div>
          <PastedRows
            rows={parsed.rows}
            selected={selected}
            namesInTarget={adding ? null : namesInTarget}
            onChange={(name, isSelected) => setOverrides(new Map(overrides).set(name, isSelected))}
          />
        </section>
      </fieldset>
      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-gray-200 bg-white px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
        <div className="mx-auto max-w-lg">
          <Button className="w-full" onClick={() => void handleAdd()} disabled={!canAdd} data-testid="paste-submit">
            {adding !== null
              ? "追加中..."
              : !isTargetsLoading && !targets.isWaitingForGroupKey && target === null
                ? "追加先を選んでください"
                : `${selected.size}件を追加`}
          </Button>
        </div>
      </div>
    </>
  )
}

export default function PastePage() {
  return (
    <AppLayout showBottomNav={false} hasBottomBar>
      <Header title="まとめて追加" showBackButton backHref="/lists" />
      <PageContainer>
        <Suspense fallback={<LoadingPage />}>
          <PastePageContent />
        </Suspense>
      </PageContainer>
    </AppLayout>
  )
}
