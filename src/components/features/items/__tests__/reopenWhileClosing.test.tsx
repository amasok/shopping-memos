import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useState, type ReactNode } from "react"
import type { ShoppingItem, Tag } from "@/lib/db"

/**
 * 保存したシートが閉じる途中（300ms）に開き直したとき（#388）。
 * シートの中身は閉じ終わるまで残るので、送信中の印が残っていると、開き直した入力を送れない。
 * タイマーは止めておき、閉じ終わる前であることを確かにする
 */
const h = vi.hoisted(() => ({
  user: null as { id: string } | null,
  groups: [] as { id: string; name: string }[],
  tags: [] as Tag[],
  createItem: vi.fn(),
  updateItem: vi.fn(),
  updateTag: vi.fn(),
}))

vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/groups/GroupSelector", () => ({ GroupSelector: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: h.user }) }))
vi.mock("@/contexts/GroupContext", () => ({
  useGroup: () => ({ selectedGroupId: undefined, setSelectedGroupId: vi.fn() }),
}))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: h.groups, isLoading: false }),
  useTags: () => ({ tags: h.tags, isLoading: false }),
  useItems: () => ({ items: [], isLoading: false }),
  useItemMutations: () => ({ createItem: h.createItem, updateItem: h.updateItem, deleteItem: vi.fn() }),
  useTagMutations: () => ({ createTag: vi.fn(), updateTag: h.updateTag, deleteTag: vi.fn() }),
}))

import TagsPage from "@/app/tags/page"
import { BottomSheet } from "@/components/ui"
import { ItemForm } from "../ItemForm"
import { ItemSelector } from "../ItemSelector"

const now = new Date()
const item = (id: string, name: string): ShoppingItem => ({
  id,
  name,
  quantity: 1,
  tagIds: [],
  createdAt: now,
  updatedAt: now,
})
const milk = item("i1", "牛乳")
const egg = item("i2", "卵")

const click = (target: HTMLElement) => act(async () => void fireEvent.click(target))
const type = (target: HTMLElement, value: string) => fireEvent.change(target, { target: { value } })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  h.user = null
  h.groups = []
  h.tags = []
  h.createItem.mockReset().mockResolvedValue({ id: "new" })
  h.updateItem.mockReset().mockResolvedValue({ id: "i1" })
  h.updateTag.mockReset().mockResolvedValue({ id: "t1" })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

/** ホームと同じく、閉じるときに編集する商品を外す */
function ItemSheet() {
  const [state, setState] = useState<{ isOpen: boolean; item: ShoppingItem | null }>({ isOpen: false, item: null })
  const close = () => setState({ isOpen: false, item: null })
  return (
    <>
      <button onClick={() => setState({ isOpen: true, item: null })}>新しく</button>
      <button onClick={() => setState({ isOpen: true, item: milk })}>牛乳を編集</button>
      <button onClick={() => setState({ isOpen: true, item: egg })}>卵を編集</button>
      <BottomSheet isOpen={state.isOpen} onClose={close}>
        <ItemForm item={state.item} onClose={close} allowContinue={!state.item} />
      </BottomSheet>
    </>
  )
}

describe("商品のシートを閉じる途中に開き直す", () => {
  it("追加したあとは空の入力で始まり、次の商品も追加できる", async () => {
    render(<ItemSheet />)
    await click(screen.getByText("新しく"))
    type(screen.getByTestId("item-name-input"), "牛乳")
    type(screen.getByTestId("item-memo-input"), "低脂肪")
    await click(screen.getByTestId("item-add-close"))

    // 閉じる途中にもう一度押しても、同じ商品を 2 つ作らない
    await click(screen.getByTestId("item-add-close"))
    expect(h.createItem).toHaveBeenCalledTimes(1)

    await click(screen.getByText("新しく"))
    expect(screen.getByTestId("item-name-input")).toHaveValue("")
    expect(screen.getByTestId("item-memo-input")).toHaveValue("")
    type(screen.getByTestId("item-name-input"), "卵")
    expect(screen.getByTestId("item-add-close")).toBeEnabled()
    await click(screen.getByTestId("item-add-close"))
    expect(h.createItem).toHaveBeenCalledTimes(2)
    expect(h.createItem).toHaveBeenLastCalledWith(expect.objectContaining({ name: "卵", memo: undefined }))
  })

  it("別の共有先に追加したあとも、始めの共有先に戻る", async () => {
    h.user = { id: "u" }
    h.groups = [{ id: "g1", name: "家族" }]
    render(<ItemSheet />)
    await click(screen.getByText("新しく"))
    await click(screen.getByRole("button", { name: "家族" }))
    type(screen.getByTestId("item-name-input"), "牛乳")
    await click(screen.getByTestId("item-add-close"))
    expect(h.createItem).toHaveBeenLastCalledWith(expect.objectContaining({ groupId: "g1" }))

    await click(screen.getByText("新しく"))
    type(screen.getByTestId("item-name-input"), "卵")
    await click(screen.getByTestId("item-add-close"))
    expect(h.createItem).toHaveBeenLastCalledWith(expect.objectContaining({ name: "卵", groupId: undefined }))
  })

  it.each(["牛乳を編集", "卵を編集"])("更新したあとの「%s」でも更新を押せる", async (next) => {
    render(<ItemSheet />)
    await click(screen.getByText("牛乳を編集"))
    await click(screen.getByTestId("item-submit"))
    expect(h.updateItem).toHaveBeenCalledTimes(1)

    await click(screen.getByText(next))
    expect(screen.getByTestId("item-submit")).toBeEnabled()
    expect(screen.getByTestId("item-submit")).toHaveTextContent("更新")
  })
})

describe("リストに商品を足すシートを閉じる途中に開き直す", () => {
  function SelectorSheet({ onSubmit }: { onSubmit: () => Promise<void> }) {
    const [isOpen, setIsOpen] = useState(false)
    return (
      <>
        <button onClick={() => setIsOpen(true)}>開く</button>
        <BottomSheet isOpen={isOpen} onClose={() => setIsOpen(false)}>
          <ItemSelector
            existingItems={[milk, egg]}
            tags={[]}
            onSubmit={async () => {
              await onSubmit()
              setIsOpen(false)
            }}
          />
        </BottomSheet>
      </>
    )
  }

  it("足したあとは何も選んでいない状態で始まり、続けて足せる", async () => {
    const onSubmit = vi.fn(async () => {})
    render(<SelectorSheet onSubmit={onSubmit} />)
    await click(screen.getByText("開く"))
    await click(screen.getByLabelText("牛乳"))
    await click(screen.getByTestId("item-selector-submit"))

    // 閉じる途中にもう一度押しても、二重に送らない
    await click(screen.getByTestId("item-selector-submit"))
    expect(onSubmit).toHaveBeenCalledTimes(1)

    await click(screen.getByText("開く"))
    expect(screen.getByLabelText("牛乳")).not.toBeChecked()
    await click(screen.getByLabelText("卵"))
    expect(screen.getByTestId("item-selector-submit")).toBeEnabled()
    await click(screen.getByTestId("item-selector-submit"))
    expect(onSubmit).toHaveBeenCalledTimes(2)
  })

  it("新規入力の商品も、閉じる途中の押し直しや開き直しで二重に送らない", async () => {
    const onSubmit = vi.fn(async () => {})
    render(<SelectorSheet onSubmit={onSubmit} />)
    await click(screen.getByText("開く"))
    await click(screen.getByTestId("tab-new"))
    type(screen.getByPlaceholderText("例: 牛乳"), "パン")
    await click(screen.getByRole("button", { name: "リストに追加" }))
    type(screen.getByPlaceholderText("例: 牛乳"), "バター")
    await click(screen.getByTestId("item-selector-submit"))
    await click(screen.getByTestId("item-selector-submit"))
    expect(onSubmit).toHaveBeenCalledTimes(1)

    await click(screen.getByText("開く"))
    expect(screen.queryByText(/新しく追加する商品/)).toBeNull()
    expect(screen.getByTestId("item-selector-submit")).toBeDisabled()
  })
})

describe("リストの作成画面", () => {
  it("作ったあとは画面を移るまで押せないまま（空のリストをもう 1 つ作らない）", async () => {
    const onSubmit = vi.fn(async () => {})
    render(<ItemSelector existingItems={[milk]} tags={[]} onSubmit={onSubmit} emptySubmitLabel="空のリストを作成" />)
    await click(screen.getByTestId("item-selector-submit"))
    expect(screen.getByTestId("item-selector-submit")).toBeDisabled()
    await click(screen.getByTestId("item-selector-submit"))
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })
})

describe("タグの編集のシートを閉じる途中に開き直す", () => {
  it.each(["t1", "t2"])("更新したあとに %s を開いても、更新を押せる", async (next) => {
    h.tags = [
      { id: "t1", name: "野菜", createdAt: now, updatedAt: now },
      { id: "t2", name: "肉", createdAt: now, updatedAt: now },
    ]
    render(<TagsPage />)
    await click(screen.getByTestId("tag-edit-t1"))
    await click(screen.getByTestId("tag-edit-submit"))
    expect(h.updateTag).toHaveBeenCalledTimes(1)

    await click(screen.getByTestId(`tag-edit-${next}`))
    expect(screen.getByTestId("tag-edit-submit")).toBeEnabled()
    expect(screen.getByTestId("tag-edit-name-input")).toHaveValue(next === "t1" ? "野菜" : "肉")
  })
})
