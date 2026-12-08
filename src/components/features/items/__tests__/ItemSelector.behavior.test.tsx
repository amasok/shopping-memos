import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ShoppingItem, Tag } from "@/lib/db"

/**
 * ItemSelector の操作 (既存の商品の選択・新しい商品の入力・送信)
 */
const h = vi.hoisted(() => ({ createTag: vi.fn() }))
vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: h.createTag }) }))

import { ItemSelector } from "../ItemSelector"

const at = new Date()
const tag = (id: string, name: string): Tag => ({ id, name, createdAt: at, updatedAt: at })
const item = (id: string, name: string, over: Partial<ShoppingItem> = {}): ShoppingItem => ({
  id, name, quantity: 1, tagIds: [], createdAt: at, updatedAt: at, ...over,
})

const TAGS = [tag("t-food", "食品"), tag("t-daily", "日用品"), tag("t-empty", "空")]
const ITEMS = [
  item("i-milk", "牛乳", { tagIds: ["t-food"], quantity: 2, memo: "低脂肪" }),
  item("i-soap", "石けん", { tagIds: ["t-daily"] }),
]

const submitButton = () => screen.getByTestId("item-selector-submit")

type SubmitFn = React.ComponentProps<typeof ItemSelector>["onSubmit"]
let onSubmit: ReturnType<typeof vi.fn<SubmitFn>>

beforeEach(() => {
  h.createTag.mockReset()
  onSubmit = vi.fn<SubmitFn>().mockResolvedValue(undefined)
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("ItemSelector: 既存の商品から選ぶ", () => {
  it("商品を選んで送ると、選んだ id を渡す。選び直すと外れる", async () => {
    render(<ItemSelector existingItems={ITEMS} tags={TAGS} onSubmit={onSubmit} submitLabel="作成" />)
    expect(submitButton()).toHaveTextContent("商品を選ぶか名前を入力")
    expect(screen.getByText("低脂肪")).toBeInTheDocument()

    fireEvent.click(screen.getByText("牛乳 ×2"))
    fireEvent.click(screen.getByText("石けん"))
    fireEvent.click(screen.getByText("石けん"))
    expect(submitButton()).toHaveTextContent("1件を作成")

    fireEvent.click(submitButton())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ selectedItemIds: ["i-milk"], newItems: [] }))
  })

  it("タグで絞り込み、見えている商品だけをまとめて選ぶ・外す", () => {
    render(<ItemSelector existingItems={ITEMS} tags={TAGS} onSubmit={onSubmit} />)
    // 商品の無いタグでは絞り込めない
    expect(screen.getByRole("button", { name: /空/ })).toBeDisabled()

    fireEvent.click(screen.getByRole("button", { name: /食品/ }))
    expect(screen.queryByText("石けん")).toBeNull()
    fireEvent.click(screen.getByTestId("select-all"))
    expect(submitButton()).toHaveTextContent("1件")

    // 絞り込みを外すと全部が見え、まとめて外すと見えている分が外れる
    fireEvent.click(screen.getByRole("button", { name: /食品/ }))
    fireEvent.click(screen.getByRole("button", { name: /日用品/ }))
    fireEvent.click(screen.getByRole("button", { name: "すべて" }))
    expect(screen.getByText("石けん")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("select-all"))
    expect(submitButton()).toHaveTextContent("2件")
    fireEvent.click(screen.getByTestId("deselect-all"))
    expect(submitButton()).toHaveTextContent("商品を選ぶか名前を入力")
  })

  it("タブで「新規入力」と「既存から選択」を切り替えられる", () => {
    render(<ItemSelector existingItems={ITEMS} tags={TAGS} onSubmit={onSubmit} />)
    fireEvent.click(screen.getByTestId("tab-new"))
    expect(screen.getByPlaceholderText("例: 牛乳")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("tab-select"))
    expect(screen.getByTestId("existing-items-list")).toBeInTheDocument()
  })

  it("既存の商品が無ければ新規入力から始まり、選択のタブでは新規入力へ案内する", () => {
    render(<ItemSelector existingItems={[]} tags={[]} onSubmit={onSubmit} />)
    expect(screen.getByPlaceholderText("例: 牛乳")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("tab-select"))
    expect(screen.getByText("買いたいものがありません")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "新規入力で追加する" }))
    expect(screen.getByPlaceholderText("例: 牛乳")).toBeInTheDocument()
  })
})

describe("ItemSelector: 新しい商品を入力する", () => {
  it("名前・メモ・数量・タグを入れてリストに足し、送ると newItems に入る", async () => {
    render(<ItemSelector existingItems={[]} tags={TAGS} onSubmit={onSubmit} />)
    expect(screen.getByRole("button", { name: "リストに追加" })).toBeDisabled()

    fireEvent.change(screen.getByPlaceholderText("例: 牛乳"), { target: { value: " 卵 " } })
    fireEvent.change(screen.getByPlaceholderText("例: 低脂肪タイプ"), { target: { value: " 10個入り " } })
    fireEvent.click(screen.getByLabelText("数量を増やす"))
    fireEvent.click(screen.getByLabelText("数量を増やす"))
    fireEvent.click(screen.getByLabelText("数量を減らす"))
    fireEvent.click(screen.getByRole("button", { name: "食品" }))
    fireEvent.click(screen.getByRole("button", { name: "日用品" }))
    fireEvent.click(screen.getByRole("button", { name: "日用品" }))
    fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))

    expect(screen.getByText("新しく追加する商品 (1件)")).toBeInTheDocument()
    expect(screen.getByText("卵 ×2")).toBeInTheDocument()
    // 入力欄は空に戻る
    expect(screen.getByPlaceholderText("例: 牛乳")).toHaveValue("")

    fireEvent.click(submitButton())
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        selectedItemIds: [],
        newItems: [{ name: "卵", quantity: 2, memo: "10個入り", tagIds: ["t-food"] }],
      })
    )
  })

  it("足した新しい商品を消せる", () => {
    render(<ItemSelector existingItems={[]} tags={[]} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByPlaceholderText("例: 牛乳"), { target: { value: "卵" } })
    fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))
    fireEvent.click(screen.getByRole("button", { name: /」を外す$/ }))
    expect(screen.queryByText(/新しく追加する商品/)).toBeNull()
  })

  it("タグの入力は Escape と × で閉じ、空のままでは作らない", () => {
    render(<ItemSelector existingItems={[]} tags={[]} onSubmit={onSubmit} />)
    fireEvent.click(screen.getByRole("button", { name: "追加" }))
    const input = screen.getByPlaceholderText("新しいタグ名")
    fireEvent.keyDown(input, { key: "Enter" })
    expect(h.createTag).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: "x" } })
    fireEvent.keyDown(input, { key: "Escape" })
    expect(screen.queryByPlaceholderText("新しいタグ名")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "追加" }))
    fireEvent.click(screen.getByLabelText("キャンセル"))
    expect(screen.queryByPlaceholderText("新しいタグ名")).toBeNull()
  })

  it("タグ名を入れて「追加」を押すと作って選ぶ", async () => {
    h.createTag.mockResolvedValue({ id: "t-new" })
    const { rerender } = render(<ItemSelector existingItems={[]} tags={[]} onSubmit={onSubmit} />)
    fireEvent.click(screen.getByRole("button", { name: "追加" }))
    fireEvent.change(screen.getByPlaceholderText("新しいタグ名"), { target: { value: "冷凍" } })
    fireEvent.click(screen.getByRole("button", { name: "追加" }))
    await waitFor(() => expect(screen.queryByPlaceholderText("新しいタグ名")).toBeNull())
    rerender(<ItemSelector existingItems={[]} tags={[tag("t-new", "冷凍")]} onSubmit={onSubmit} />)
    expect(screen.getByRole("button", { name: "冷凍" })).toHaveClass("bg-blue-600")
  })
})

describe("ItemSelector: 送信とキャンセル", () => {
  it("送信に失敗したら、もう一度押せるように戻す", async () => {
    onSubmit.mockRejectedValueOnce(new Error("失敗"))
    render(<ItemSelector existingItems={ITEMS} tags={[]} onSubmit={onSubmit} submittingLabel="送信中" />)
    fireEvent.click(screen.getByText("石けん"))
    fireEvent.click(submitButton())
    await waitFor(() => expect(submitButton()).not.toBeDisabled())
    expect(submitButton()).toHaveTextContent("1件を追加")
  })

  it("送信中は送信中の文言を出す", async () => {
    onSubmit.mockReturnValue(new Promise(() => {}))
    render(<ItemSelector existingItems={ITEMS} tags={[]} onSubmit={onSubmit} submittingLabel="送信中" />)
    fireEvent.click(screen.getByText("石けん"))
    fireEvent.click(submitButton())
    await waitFor(() => expect(submitButton()).toHaveTextContent("送信中"))
  })

  it("showCancel ならキャンセルを出し、押すと onCancel を呼ぶ", () => {
    const onCancel = vi.fn()
    render(<ItemSelector existingItems={ITEMS} tags={[]} onSubmit={onSubmit} showCancel onCancel={onCancel} />)
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }))
    expect(onCancel).toHaveBeenCalled()
  })
})
