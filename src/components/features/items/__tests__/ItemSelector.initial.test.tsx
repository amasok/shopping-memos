import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ShoppingItem } from "@/lib/db"

/** ItemSelector の初めの選択（#256。shopping「リストの作成画面の初めの選択」） */
vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: vi.fn() }) }))

import { ItemSelector } from "../ItemSelector"

const at = new Date()
const item = (id: string, name: string): ShoppingItem => ({ id, name, quantity: 1, tagIds: [], createdAt: at, updatedAt: at })
const A = item("a", "牛乳")
const B = item("b", "卵")
const C = item("c", "パン")

type SubmitFn = React.ComponentProps<typeof ItemSelector>["onSubmit"]
let onSubmit: ReturnType<typeof vi.fn<SubmitFn>>
const submit = () => screen.getByTestId("item-selector-submit")

beforeEach(() => {
  onSubmit = vi.fn<SubmitFn>().mockResolvedValue(undefined)
})
afterEach(cleanup)

function renderSelector(items: ShoppingItem[], initialSelectedIds?: string[]) {
  return render(
    <ItemSelector existingItems={items} tags={[]} onSubmit={onSubmit} submitLabel="作成" initialSelectedIds={initialSelectedIds} />
  )
}

describe("ItemSelector: 初めの選択", () => {
  it("渡した商品が初めから選ばれ、そのまま送れる", async () => {
    renderSelector([A, B, C], ["a", "b"])
    expect(submit()).toHaveTextContent("2件を作成")
    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ selectedItemIds: ["a", "b"], newItems: [] }))
  })

  it("一覧にない ID と重なった ID は無視する", () => {
    renderSelector([A, B], ["a", "missing", "a"])
    expect(submit()).toHaveTextContent("1件を作成")
  })

  it("一覧が後から届いたら、初めて届いたときに 1 回だけ当てる", () => {
    const view = renderSelector([], ["b"])
    view.rerender(<ItemSelector existingItems={[A, B]} tags={[]} onSubmit={onSubmit} submitLabel="作成" initialSelectedIds={["b"]} />)
    fireEvent.click(screen.getByTestId("tab-select"))
    expect(submit()).toHaveTextContent("1件を作成")
    // 外したあとに一覧が変わっても、また選ばれはしない
    fireEvent.click(screen.getByText("卵"))
    view.rerender(<ItemSelector existingItems={[A, B, C]} tags={[]} onSubmit={onSubmit} submitLabel="作成" initialSelectedIds={["b"]} />)
    expect(submit()).toHaveTextContent("商品を選ぶか名前を入力")
  })

  it("空の一覧で描いたあとに一覧が届いたら、買いたいものからのタブに移って一覧を出す（#62 O9）", () => {
    const view = renderSelector([], ["b"])
    expect(screen.queryByTestId("existing-items-list")).toBeNull()
    view.rerender(<ItemSelector existingItems={[A, B]} tags={[]} onSubmit={onSubmit} submitLabel="作成" initialSelectedIds={["b"]} />)
    expect(screen.getByTestId("existing-items-list")).toBeInTheDocument()
    expect(submit()).toHaveTextContent("1件を作成")
  })

  it("新規入力のタブを自分で選んでいたら、一覧が届いてもタブを変えない", () => {
    const view = renderSelector([])
    fireEvent.click(screen.getByTestId("tab-new"))
    view.rerender(<ItemSelector existingItems={[A, B]} tags={[]} onSubmit={onSubmit} submitLabel="作成" />)
    expect(screen.queryByTestId("existing-items-list")).toBeNull()
  })

  it("新規入力に名前を入れていたら、一覧が届いてもタブを変えない", () => {
    const view = renderSelector([])
    fireEvent.change(screen.getByLabelText("商品名"), { target: { value: "バター" } })
    view.rerender(<ItemSelector existingItems={[A, B]} tags={[]} onSubmit={onSubmit} submitLabel="作成" />)
    expect(screen.queryByTestId("existing-items-list")).toBeNull()
    expect(screen.getByLabelText("商品名")).toHaveValue("バター")
  })

  it.each([
    ["数量を変えて", () => fireEvent.click(screen.getByLabelText("数量を増やす"))],
    ["タグを選んで", () => fireEvent.click(screen.getByRole("button", { name: "野菜" }))],
  ])("新規入力で%sいたら、一覧が届いてもタブを変えない（#311）", (_label, change) => {
    const tags = [{ id: "t1", name: "野菜", createdAt: at, updatedAt: at }]
    const selector = (items: ShoppingItem[]) => (
      <ItemSelector existingItems={items} tags={tags} onSubmit={onSubmit} submitLabel="作成" />
    )
    const view = render(selector([]))
    change()
    view.rerender(selector([A, B]))
    expect(screen.queryByTestId("existing-items-list")).toBeNull()
    expect(screen.getByLabelText("商品名")).toBeInTheDocument()
  })

  it("一覧が変わると、一覧にない商品は選んだ状態から外れる", () => {
    const view = renderSelector([A, B], ["a", "b"])
    view.rerender(<ItemSelector existingItems={[B, C]} tags={[]} onSubmit={onSubmit} submitLabel="作成" initialSelectedIds={["a", "b"]} />)
    expect(submit()).toHaveTextContent("1件を作成")
  })

  it("渡さなければ今どおり何も選ばれていない", () => {
    renderSelector([A, B])
    expect(submit()).toHaveTextContent("商品を選ぶか名前を入力")
  })
})
