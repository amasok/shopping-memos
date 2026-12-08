import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ShoppingItem } from "@/lib/db"

/**
 * 壊しにいく側（#260）: 自動確定・二度押し・途中の失敗の照らし合わせ・emptySubmitLabel
 */
const h = vi.hoisted(() => ({ createTag: vi.fn() }))
vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: h.createTag }) }))

import { ItemSelector } from "../ItemSelector"
import { ToastProvider } from "@/contexts/ToastContext"
import { PartialSubmitError } from "../partialSubmit"

type SubmitFn = React.ComponentProps<typeof ItemSelector>["onSubmit"]

const at = new Date()
const ITEMS: ShoppingItem[] = [
  { id: "a", name: "りんご", quantity: 1, tagIds: [], createdAt: at, updatedAt: at },
]

const submit = () => screen.getByTestId("item-selector-submit")
const nameInput = () => screen.getByPlaceholderText("例: 牛乳") as HTMLInputElement

function render_(onSubmit: SubmitFn, props: Partial<React.ComponentProps<typeof ItemSelector>> = {}) {
  render(
    <ToastProvider>
      <ItemSelector existingItems={[]} tags={[]} onSubmit={onSubmit} submitLabel="追加" {...props} />
    </ToastProvider>
  )
}

function type(name: string) {
  fireEvent.change(nameInput(), { target: { value: name } })
}
function addNew(name: string) {
  type(name)
  fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))
}
function newItemNames() {
  const box = screen.queryByText(/新しく追加する商品/)?.parentElement
  if (!box) return []
  return within(box).getAllByRole("listitem").map((li) => li.textContent)
}
function deferred() {
  let resolve!: () => void
  let reject!: (e: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("送信の二度押し", () => {
  it("自動確定の商品は、送信中に作成のボタンを続けて押しても 1 回・1 件だけ送られる", async () => {
    const d = deferred()
    const onSubmit = vi.fn<SubmitFn>().mockReturnValue(d.promise)
    render_(onSubmit)
    type("牛乳")
    fireEvent.click(submit())
    fireEvent.click(submit())
    fireEvent.click(submit())
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit.mock.calls[0][0].newItems).toHaveLength(1)
    expect(newItemNames()).toEqual([expect.stringContaining("牛乳")])
    await act(async () => d.resolve())
  })

  it("送信中の作成のボタンは押せず、名前を入れ直しても件数は増えても送信は 1 回のまま", async () => {
    const d = deferred()
    const onSubmit = vi.fn<SubmitFn>().mockReturnValue(d.promise)
    render_(onSubmit)
    type("牛乳")
    fireEvent.click(submit())
    expect(submit()).toBeDisabled()
    type("卵")
    fireEvent.click(submit())
    expect(onSubmit).toHaveBeenCalledTimes(1)
    await act(async () => d.resolve())
  })
})

describe("送信中にフォームへ名前を入れ直したとき", () => {
  it("失敗したあとも、入れ直した名前は消えず、押し直すと送った商品と入れ直した商品がそれぞれ 1 件ずつ送られる", async () => {
    const d = deferred()
    const onSubmit = vi.fn<SubmitFn>().mockReturnValueOnce(d.promise).mockResolvedValue(undefined)
    render_(onSubmit)
    type("牛乳")
    fireEvent.click(submit())
    type("卵")
    await act(async () => d.reject(new Error("boom")))
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(nameInput().value).toBe("卵")
    expect(newItemNames()).toHaveLength(1)
    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1][0].newItems.map((i) => i.name)).toEqual(["牛乳", "卵"])
  })

  it("途中の失敗(1 件済み)のあと、送信中に入れ直した名前の入力は残り、済んだ 1 件だけが外れる", async () => {
    const d = deferred()
    render_(vi.fn<SubmitFn>().mockReturnValue(d.promise))
    addNew("X")
    type("Y")
    fireEvent.click(submit()) // X, Y を送る
    type("W")
    await act(async () => d.reject(new PartialSubmitError([], 1, new Error("Y"))))
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(newItemNames()).toEqual([expect.stringContaining("Y")])
    expect(nameInput().value).toBe("W")
  })
})

describe("PartialSubmitError の doneNewItemCount が範囲外のとき", () => {
  it("送った件数より多くても、送っていない（送信中に足した）商品は消えない", async () => {
    const d = deferred()
    render_(vi.fn<SubmitFn>().mockReturnValue(d.promise))
    addNew("X")
    addNew("Y")
    fireEvent.click(submit())
    addNew("W")
    await act(async () => d.reject(new PartialSubmitError([], 99, new Error("boom"))))
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(newItemNames()).toEqual([expect.stringContaining("W")])
  })

  it("0 件なら、送った商品はすべて残る", async () => {
    render_(vi.fn<SubmitFn>().mockRejectedValue(new PartialSubmitError([], 0, new Error("boom"))))
    addNew("X")
    type("Y")
    fireEvent.click(submit())
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(newItemNames()).toHaveLength(2)
    expect(nameInput().value).toBe("")
  })

  it("自動確定の商品まで済んだ（件数 = 送った件数）なら新規追加アイテムの欄が空になる", async () => {
    render_(vi.fn<SubmitFn>().mockRejectedValue(new PartialSubmitError([], 2, new Error("boom"))))
    addNew("X")
    type("Y")
    fireEvent.click(submit())
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument())
    expect(screen.queryByText(/新しく追加する商品/)).toBeNull()
  })

  it("負の件数でも商品を消さない・例外にならない", async () => {
    render_(vi.fn<SubmitFn>().mockRejectedValue(new PartialSubmitError([], -1, new Error("boom"))))
    addNew("X")
    fireEvent.click(submit())
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(newItemNames()).toHaveLength(1)
  })

  it("選んだ既存商品は doneItemIds のものだけ外れ、自動確定の商品は残る", async () => {
    render(
      <ToastProvider>
        <ItemSelector
          existingItems={[...ITEMS, { ...ITEMS[0], id: "b", name: "みかん" }]}
          tags={[]}
          onSubmit={vi.fn<SubmitFn>().mockRejectedValue(new PartialSubmitError(["a"], 0, new Error("b")))}
          submitLabel="追加"
          initialSelectedIds={["a", "b"]}
        />
      </ToastProvider>
    )
    fireEvent.click(screen.getByTestId("tab-new"))
    type("牛乳")
    expect(submit()).toHaveTextContent("3件を")
    fireEvent.click(submit())
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(submit()).toHaveTextContent("2件を")
  })
})

describe("emptySubmitLabel ありで送信に失敗したとき", () => {
  it("失敗の知らせを出し、ボタンは空のリストの文言に戻って押し直せる", async () => {
    const onSubmit = vi.fn<SubmitFn>().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined)
    render_(onSubmit, { emptySubmitLabel: "空のリストを作成", failurePhrase: "リストを作成できませんでした" })
    fireEvent.click(submit())
    await waitFor(() => expect(screen.getByText(/リストを作成できませんでした/)).toBeInTheDocument())
    expect(submit()).toHaveTextContent("空のリストを作成")
    expect(submit()).not.toBeDisabled()
    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit).toHaveBeenLastCalledWith({ selectedItemIds: [], newItems: [] })
  })

  it("空白だけの名前は空のリストとして送り、新しい商品は送らない", async () => {
    const onSubmit = vi.fn<SubmitFn>().mockResolvedValue(undefined)
    render_(onSubmit, { emptySubmitLabel: "空のリストを作成" })
    type("   ")
    expect(submit()).toHaveTextContent("空のリストを作成")
    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ selectedItemIds: [], newItems: [] }))
  })

  it("emptySubmitLabel がないと、0 件では押せず送らない", () => {
    const onSubmit = vi.fn<SubmitFn>()
    render_(onSubmit)
    expect(submit()).toBeDisabled()
    fireEvent.click(submit())
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe("入力の境界", () => {
  it("メモが空白だけなら undefined、前後の空白は取って送る", async () => {
    const onSubmit = vi.fn<SubmitFn>().mockResolvedValue(undefined)
    render_(onSubmit)
    type("  卵  ")
    fireEvent.change(screen.getByPlaceholderText("例: 低脂肪タイプ"), { target: { value: "   " } })
    fireEvent.click(submit())
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        selectedItemIds: [],
        newItems: [{ name: "卵", quantity: 1, memo: undefined, tagIds: [] }],
      })
    )
  })

  it("送る newItems に画面の中だけの key を含めない", async () => {
    const onSubmit = vi.fn<SubmitFn>().mockResolvedValue(undefined)
    render_(onSubmit)
    addNew("X")
    type("Y")
    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    for (const item of onSubmit.mock.calls[0][0].newItems) expect(item).not.toHaveProperty("key")
  })

  it("同じ名前の商品を 2 回足して 1 件外しても、もう 1 件は残る（key で照らし合わせる）", () => {
    render_(vi.fn<SubmitFn>())
    addNew("牛乳")
    addNew("牛乳")
    fireEvent.click(screen.getAllByRole("button", { name: /」を外す$/ })[0])
    expect(newItemNames()).toHaveLength(1)
  })

  it("失敗して押し直すと、確定した商品が重複して増えない", async () => {
    const onSubmit = vi.fn<SubmitFn>().mockRejectedValue(new Error("boom"))
    render_(onSubmit)
    type("牛乳")
    fireEvent.click(submit())
    await waitFor(() => expect(submit()).not.toBeDisabled())
    fireEvent.click(submit())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(onSubmit.mock.calls[1][0].newItems).toHaveLength(1)
    expect(newItemNames()).toHaveLength(1)
  })
})
