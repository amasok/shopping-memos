import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ShoppingItem, Tag } from "@/lib/db"

/**
 * 入力中の新しい商品の自動確定と、作成・追加のボタンの文言（#260。shopping「入力中の新しい商品の自動確定」「作成・追加のボタンの文言」）
 */
const h = vi.hoisted(() => ({ createTag: vi.fn() }))
vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: h.createTag }) }))

import { ItemSelector } from "../ItemSelector"
import { ToastProvider } from "@/contexts/ToastContext"

const at = new Date()
const TAGS: Tag[] = [{ id: "t1", name: "食品", createdAt: at, updatedAt: at }]
const ITEMS: ShoppingItem[] = [
  { id: "a", name: "りんご", quantity: 1, tagIds: [], createdAt: at, updatedAt: at },
]

type SubmitFn = React.ComponentProps<typeof ItemSelector>["onSubmit"]
let onSubmit: ReturnType<typeof vi.fn<SubmitFn>>

const submit = () => screen.getByTestId("item-selector-submit")
const nameInput = () => screen.getByPlaceholderText("例: 牛乳")

function renderSelector(props: Partial<React.ComponentProps<typeof ItemSelector>> = {}) {
  return render(
    <ToastProvider>
      <ItemSelector existingItems={ITEMS} tags={TAGS} onSubmit={onSubmit} submitLabel="リストを作成" {...props} />
    </ToastProvider>
  )
}

beforeEach(() => {
  onSubmit = vi.fn<SubmitFn>().mockResolvedValue(undefined)
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("入力中の新しい商品の自動確定", () => {
  it("名前を入れたまま作成すると入力した商品がリストに入る", async () => {
    renderSelector()
    fireEvent.click(screen.getByTestId("tab-new"))
    fireEvent.change(nameInput(), { target: { value: "  牛乳 " } })
    fireEvent.click(submit())
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        selectedItemIds: [],
        newItems: [{ name: "牛乳", quantity: 1, memo: undefined, tagIds: [] }],
      })
    )
  })

  it("入力した数量・メモ・タグも一緒に確定する", async () => {
    renderSelector()
    fireEvent.click(screen.getByTestId("tab-new"))
    fireEvent.change(nameInput(), { target: { value: "卵" } })
    fireEvent.change(screen.getByPlaceholderText("例: 低脂肪タイプ"), { target: { value: "Mサイズ" } })
    fireEvent.click(screen.getByLabelText("数量を増やす"))
    fireEvent.click(screen.getByRole("button", { name: "食品" }))
    fireEvent.click(submit())
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        selectedItemIds: [],
        newItems: [{ name: "卵", quantity: 2, memo: "Mサイズ", tagIds: ["t1"] }],
      })
    )
  })

  it("確定済みの新しい商品と入力中の商品を両方送る", async () => {
    renderSelector()
    fireEvent.click(screen.getByTestId("tab-new"))
    fireEvent.change(nameInput(), { target: { value: "牛乳" } })
    fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))
    fireEvent.change(nameInput(), { target: { value: "卵" } })
    expect(submit()).toHaveTextContent("2件をリストを作成")
    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0].newItems.map((i) => i.name)).toEqual(["牛乳", "卵"])
  })

  it("買いたいもののタブを見ていても入力中の商品を確定する", async () => {
    renderSelector()
    fireEvent.click(screen.getByTestId("tab-new"))
    fireEvent.change(nameInput(), { target: { value: "パン" } })
    fireEvent.click(screen.getByTestId("tab-select"))
    fireEvent.click(screen.getByText("りんご"))
    expect(submit()).toHaveTextContent("2件をリストを作成")
    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const sent = onSubmit.mock.calls[0][0]
    expect(sent.selectedItemIds).toEqual(["a"])
    expect(sent.newItems.map((i) => i.name)).toEqual(["パン"])
  })

  it("名前が空白だけなら入力中の商品として送らない", async () => {
    renderSelector()
    fireEvent.click(screen.getByTestId("tab-new"))
    fireEvent.change(nameInput(), { target: { value: "   " } })
    fireEvent.change(screen.getByPlaceholderText("例: 低脂肪タイプ"), { target: { value: "メモだけ" } })
    fireEvent.click(screen.getByTestId("tab-select"))
    fireEvent.click(screen.getByText("りんご"))
    expect(submit()).toHaveTextContent("1件をリストを作成")
    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ selectedItemIds: ["a"], newItems: [] }))
  })

  it("自動で確定した商品は送信に失敗しても新規追加アイテムに残る", async () => {
    onSubmit.mockRejectedValueOnce(new Error("boom"))
    renderSelector({ failurePhrase: "リストを作成できませんでした" })
    fireEvent.click(screen.getByTestId("tab-new"))
    fireEvent.change(nameInput(), { target: { value: "牛乳" } })
    fireEvent.click(submit())

    expect(await screen.findByRole("alert")).toHaveTextContent("リストを作成できませんでした")
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(screen.getByText("新しく追加する商品 (1件)")).toBeInTheDocument()
    expect(nameInput()).toHaveValue("")
    expect(submit()).toHaveTextContent("1件をリストを作成")

    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1][0].newItems.map((i) => i.name)).toEqual(["牛乳"])
  })
})

describe("作成・追加のボタンの文言", () => {
  it("名前を入れるとボタンの件数に数える", () => {
    renderSelector()
    fireEvent.click(screen.getByTestId("tab-new"))
    fireEvent.change(nameInput(), { target: { value: "牛乳" } })
    expect(submit()).toHaveTextContent("1件をリストを作成")
    expect(submit()).not.toBeDisabled()
  })

  it("何も選ばず何も入力していないリストへの追加のボタンは理由を出して押せない", () => {
    renderSelector({ submitLabel: "追加" })
    expect(submit()).toHaveTextContent("商品を選ぶか名前を入力")
    expect(submit()).toBeDisabled()
  })

  it("名前が空白だけなら件数に数えない", () => {
    renderSelector({ submitLabel: "追加" })
    fireEvent.click(screen.getByTestId("tab-new"))
    fireEvent.change(nameInput(), { target: { value: "  " } })
    expect(submit()).toHaveTextContent("商品を選ぶか名前を入力")
    expect(submit()).toBeDisabled()
  })

  it("emptySubmitLabel を渡すと 0 件でもその文言で押せて、空で送る", async () => {
    renderSelector({ emptySubmitLabel: "空のリストを作成" })
    expect(submit()).toHaveTextContent("空のリストを作成")
    expect(submit()).not.toBeDisabled()
    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ selectedItemIds: [], newItems: [] }))
  })
})
