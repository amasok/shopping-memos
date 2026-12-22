import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/** リストの作成画面の初めの選択（#256。shopping「リストの作成画面の初めの選択」） */
type Item = { id: string; name: string; quantity: number; tagIds: string[]; groupId?: string; createdAt: Date }
const h = vi.hoisted(() => ({
  query: "",
  items: [] as Item[],
  createList: vi.fn(),
  addNewItemToList: vi.fn(),
  showError: vi.fn(),
  push: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push }),
  useSearchParams: () => new URLSearchParams(h.query),
}))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/groups/GroupSelector", () => ({
  GroupSelector: ({ onGroupChange }: { onGroupChange: (id: string | undefined) => void }) => (
    <div>
      <button type="button" data-testid="switch-personal" onClick={() => onGroupChange(undefined)} />
      <button type="button" data-testid="switch-g1" onClick={() => onGroupChange("g1")} />
    </div>
  ),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "u" } }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined, setSelectedGroupId: vi.fn() }) }))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: h.showError, showToast: vi.fn() }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [{ id: "g1", name: "家族" }], isLoading: false }),
  useItems: ({ groupId }: { groupId?: string }) => ({ items: h.items.filter((i) => i.groupId === groupId), isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useListMutations: () => ({ createList: h.createList, addNewItemToList: h.addNewItemToList }),
  useTagMutations: () => ({ createTag: vi.fn() }),
}))

import NewListPage from "../page"

const item = (id: string, name: string, groupId?: string): Item => ({ id, name, quantity: 1, tagIds: [], groupId, createdAt: new Date() })
const submit = () => screen.getByTestId("item-selector-submit")
const nameInput = () => screen.getByPlaceholderText("例: 牛乳")

const makeItems = (n: number) => Array.from({ length: n }, (_, i) => item(`id-${i}`, `商品${i}`))

beforeEach(() => {
  h.query = ""
  h.items = []
  h.createList.mockReset().mockResolvedValue({ id: "list-1" })
  h.addNewItemToList.mockReset().mockResolvedValue(undefined)
  h.showError.mockReset()
  h.push.mockReset()
})
afterEach(cleanup)

/** #260 壊しにいく側: itemIds・itemId の重なりと 500 件の境界 */
describe("itemIds と itemId の 500 件の境界", () => {
  it.each([
    [499, 499],
    [500, 500],
    [501, 500],
  ])("itemIds が重なりなしで %i 件なら %i 件が選ばれる", async (given, selected) => {
    h.items = makeItems(502)
    h.query = `itemIds=${h.items.slice(0, given).map((i) => i.id).join(",")}`
    render(<NewListPage />)
    expect(submit()).toHaveTextContent(`${selected}件を`)
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledTimes(1))
    expect(h.createList.mock.calls[0][0].itemIds).toHaveLength(selected)
  })

  it("itemIds が 499 件なら、itemId の 1 件は入り、500 件になる", async () => {
    h.items = makeItems(502)
    const ids = h.items.map((i) => i.id)
    h.query = `itemIds=${ids.slice(0, 499).join(",")}&itemId=${ids[499]}`
    render(<NewListPage />)
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledTimes(1))
    const sent = h.createList.mock.calls[0][0].itemIds as string[]
    expect(sent).toHaveLength(500)
    expect(sent[499]).toBe(ids[499])
  })

  it("itemIds が 500 件なら、別の itemId は 501 件目として無視する", async () => {
    h.items = makeItems(502)
    const ids = h.items.map((i) => i.id)
    h.query = `itemIds=${ids.slice(0, 500).join(",")}&itemId=${ids[500]}`
    render(<NewListPage />)
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledTimes(1))
    const sent = h.createList.mock.calls[0][0].itemIds as string[]
    expect(sent).toHaveLength(500)
    expect(sent).not.toContain(ids[500])
  })

  it("itemIds の 500 件のうちに itemId が含まれていれば、重なりは数えず 500 件のまま", async () => {
    h.items = makeItems(502)
    const ids = h.items.map((i) => i.id)
    h.query = `itemIds=${ids.slice(0, 500).join(",")}&itemId=${ids[3]}`
    render(<NewListPage />)
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledTimes(1))
    expect(new Set(h.createList.mock.calls[0][0].itemIds).size).toBe(500)
    expect(h.createList.mock.calls[0][0].itemIds).toHaveLength(500)
  })

  it("先頭に重なる ID があっても、重なりを除いた 500 件が選ばれる（重なりが枠を食わない）", async () => {
    h.items = makeItems(502)
    const ids = h.items.map((i) => i.id)
    h.query = `itemIds=${[ids[0], ids[0], ...ids.slice(0, 500)].join(",")}&itemId=${ids[0]}`
    render(<NewListPage />)
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledTimes(1))
    expect(h.createList.mock.calls[0][0].itemIds).toEqual(ids.slice(0, 500))
  })

  it("空の要素・前後の空白・重なりは数えずに並びのまま使う", async () => {
    h.items = makeItems(5)
    h.query = "itemIds=,%20id-2%20,,id-1,id-2,&itemId=id-1"
    render(<NewListPage />)
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledTimes(1))
    expect(h.createList.mock.calls[0][0].itemIds).toEqual(["id-2", "id-1"])
  })

  it("500 件を超える一覧にない ID が先頭に並ぶと、その後ろの一覧にある商品は選ばれない（仕様どおり先頭 500 件で切る）", async () => {
    h.items = makeItems(3)
    const junk = Array.from({ length: 500 }, (_, i) => `missing-${i}`)
    h.query = `itemIds=${junk.join(",")},id-0`
    render(<NewListPage />)
    expect(submit()).toHaveTextContent("空のリストを作成")
  })
})

/** #260 壊しにいく側: 空のリストと自動確定の組み合わせ */
describe("リストの作成画面の自動確定と空のリスト", () => {
  it("空白だけの名前なら、空のリストを作成のまま、商品を入れずに作る", async () => {
    h.items = makeItems(2)
    render(<NewListPage />)
    fireEvent.click(screen.getByTestId("tab-new"))
    fireEvent.change(nameInput(), { target: { value: "   " } })
    expect(submit()).toHaveTextContent("空のリストを作成")
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledWith({ name: "買い物リスト", groupId: undefined, itemIds: [] }))
  })

  it("空のリストの作成に失敗したら、リストの詳細へ移らず、押し直せる", async () => {
    h.createList.mockReset().mockRejectedValueOnce(new Error("boom")).mockResolvedValue({ id: "list-1" })
    vi.spyOn(console, "error").mockImplementation(() => {})
    render(<NewListPage />)
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(h.push).not.toHaveBeenCalled()
    expect(submit()).toHaveTextContent("空のリストを作成")
    fireEvent.click(submit())
    await waitFor(() => expect(h.push).toHaveBeenCalledTimes(1))
    expect(h.createList).toHaveBeenCalledTimes(2)
  })

  it("空のリストの作成ボタンを続けて押しても、リストは 1 つだけ作る", async () => {
    let resolve!: (v: { id: string }) => void
    h.createList.mockReset().mockReturnValue(new Promise((r) => (resolve = r)))
    render(<NewListPage />)
    fireEvent.click(submit())
    fireEvent.click(submit())
    expect(h.createList).toHaveBeenCalledTimes(1)
    resolve({ id: "list-1" })
    await waitFor(() => expect(h.push).toHaveBeenCalledTimes(1))
  })
})

describe("自動確定した新しい商品", () => {
  it("名前を入れたまま作成すると、その商品をリストに 1 件だけ入れてから詳細へ移り、平文を sessionStorage に残さない（#299）", async () => {
    sessionStorage.clear()
    render(<NewListPage />)
    fireEvent.change(nameInput(), { target: { value: "牛乳" } })
    fireEvent.click(submit())
    await waitFor(() => expect(h.push).toHaveBeenCalledTimes(1))
    expect(h.addNewItemToList.mock.calls).toEqual([[{ listId: "list-1", name: "牛乳", quantity: 1, tagIds: [] }]])
    expect(h.addNewItemToList.mock.invocationCallOrder[0]).toBeLessThan(h.push.mock.invocationCallOrder[0])
    expect(sessionStorage).toHaveLength(0)
  })

  it("新しい商品を入れられなくても、入れられなかった名前を知らせて詳細へ移る（リストを二重に作らせない）", async () => {
    h.addNewItemToList.mockRejectedValueOnce(new Error("boom"))
    vi.spyOn(console, "error").mockImplementation(() => {})
    render(<NewListPage />)
    fireEvent.change(nameInput(), { target: { value: "牛乳" } })
    fireEvent.click(submit())
    await waitFor(() => expect(h.push).toHaveBeenCalledTimes(1))
    expect(h.showError).toHaveBeenCalledWith(expect.stringContaining("牛乳"))
    expect(h.createList).toHaveBeenCalledTimes(1)
  })
})
