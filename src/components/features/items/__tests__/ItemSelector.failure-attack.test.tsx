import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"

vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: vi.fn() }) }))

import { ItemSelector } from "../ItemSelector"
import { ToastProvider } from "@/contexts/ToastContext"
import type { ShoppingItem } from "@/lib/db"

const items: ShoppingItem[] = [
  { id: "i1", name: "牛乳", quantity: 1, tagIds: [], createdAt: new Date(), updatedAt: new Date() },
]

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}))

describe("ItemSelector 失敗の知らせ (attack)", () => {
  it("失敗のあと押し直して成功すると 2 回送られ、知らせは出ない", async () => {
    const onSubmit = vi.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce(undefined)
    render(<ToastProvider><ItemSelector existingItems={items} tags={[]} onSubmit={onSubmit} /></ToastProvider>)
    fireEvent.click(screen.getByLabelText("牛乳"))
    fireEvent.click(screen.getByTestId("item-selector-submit"))
    await screen.findByRole("alert")
    await waitFor(() => expect(screen.getByTestId("item-selector-submit")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("item-selector-submit"))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit.mock.calls[1][0]).toEqual(onSubmit.mock.calls[0][0])
  })

  it("オフラインでは句がオフラインの文言に入り、サーバーのメッセージは出ない", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    const onSubmit = vi.fn().mockRejectedValue(new Error("SECRET-DETAIL"))
    render(
      <ToastProvider>
        <ItemSelector existingItems={items} tags={[]} onSubmit={onSubmit} failurePhrase="リストを作成できませんでした" />
      </ToastProvider>
    )
    fireEvent.click(screen.getByLabelText("牛乳"))
    fireEvent.click(screen.getByTestId("item-selector-submit"))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "オフラインのためリストを作成できませんでした。通信できるところでもう一度お試しください"
    )
    expect(document.body.textContent).not.toContain("SECRET-DETAIL")
  })

  it("送信中の二度押しは onSubmit を 1 回だけ呼ぶ", async () => {
    let reject!: (e: Error) => void
    const onSubmit = vi.fn(() => new Promise<void>((_, rj) => { reject = rj }))
    render(<ToastProvider><ItemSelector existingItems={items} tags={[]} onSubmit={onSubmit} /></ToastProvider>)
    fireEvent.click(screen.getByLabelText("牛乳"))
    const btn = screen.getByTestId("item-selector-submit")
    fireEvent.click(btn)
    fireEvent.click(btn)
    expect(onSubmit).toHaveBeenCalledTimes(1)
    reject(new Error("x"))
    await screen.findByRole("alert")
  })
})
