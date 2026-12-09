import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

/**
 * 新しい商品の送信中の操作（#260。shopping「新しい商品の送信中の操作」）
 */
const h = vi.hoisted(() => ({ createTag: vi.fn() }))
vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: h.createTag }) }))

import { ItemSelector } from "../ItemSelector"
import { ToastProvider } from "@/contexts/ToastContext"
import { PartialSubmitError } from "../partialSubmit"

type SubmitFn = React.ComponentProps<typeof ItemSelector>["onSubmit"]

const submit = () => screen.getByTestId("item-selector-submit")
const nameInput = () => screen.getByPlaceholderText("例: 牛乳")

function addNew(name: string) {
  fireEvent.change(nameInput(), { target: { value: name } })
  fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))
}

function newItemNames() {
  const box = screen.queryByText(/新しく追加する商品/)?.parentElement
  if (!box) return []
  return within(box).getAllByRole("listitem").map((li) => li.textContent)
}

function deferred() {
  let reject!: (e: unknown) => void
  const promise = new Promise<void>((_, r) => {
    reject = r
  })
  return { promise, reject }
}

function renderSelector(onSubmit: SubmitFn) {
  render(
    <ToastProvider>
      <ItemSelector existingItems={[]} tags={[]} onSubmit={onSubmit} submitLabel="追加" />
    </ToastProvider>
  )
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("新しい商品の送信中の操作", () => {
  it("送信中は新しい商品を外せない", async () => {
    const d = deferred()
    renderSelector(vi.fn<SubmitFn>().mockReturnValue(d.promise))
    addNew("X")
    addNew("Y")
    fireEvent.click(submit())
    const removes = screen.getAllByRole("button", { name: /」を外す$/ })
    expect(removes).toHaveLength(2)
    for (const b of removes) expect(b).toBeDisabled()
    fireEvent.click(removes[0])
    expect(newItemNames()).toEqual(["X", "Y"])

    await act(async () => {
      d.reject(new Error("boom"))
    })
    await waitFor(() => expect(submit()).not.toBeDisabled())
    for (const b of screen.getAllByRole("button", { name: /」を外す$/ })) expect(b).not.toBeDisabled()
  })

  it("途中で失敗するとまだ送っていない新しい商品は残る", async () => {
    renderSelector(vi.fn<SubmitFn>().mockRejectedValue(new PartialSubmitError([], 1, new Error("Y"))))
    addNew("X")
    addNew("Y")
    addNew("Z")
    fireEvent.click(submit())
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(newItemNames()).toEqual(["Y", "Z"])
  })

  it("送信中に足した新しい商品は途中の失敗で消えない", async () => {
    const d = deferred()
    renderSelector(vi.fn<SubmitFn>().mockReturnValue(d.promise))
    addNew("X")
    addNew("Y")
    fireEvent.click(submit())
    addNew("W")
    expect(newItemNames()).toEqual(["X", "Y", "W"])

    await act(async () => {
      d.reject(new PartialSubmitError([], 1, new Error("Y")))
    })
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(newItemNames()).toEqual(["Y", "W"])
  })
})
