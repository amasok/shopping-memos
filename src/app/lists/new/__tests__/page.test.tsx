import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/** リストの作成画面の初めの選択（#256。shopping「リストの作成画面の初めの選択」） */
type Item = { id: string; name: string; quantity: number; tagIds: string[]; groupId?: string; createdAt: Date }
const h = vi.hoisted(() => ({
  query: "",
  items: [] as Item[],
  createList: vi.fn(),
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
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: vi.fn(), showToast: vi.fn() }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [{ id: "g1", name: "家族" }], isLoading: false }),
  useItems: ({ groupId }: { groupId?: string }) => ({ items: h.items.filter((i) => i.groupId === groupId), isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useListMutations: () => ({ createList: h.createList }),
  useTagMutations: () => ({ createTag: vi.fn() }),
}))

import NewListPage from "../page"

const item = (id: string, name: string, groupId?: string): Item => ({ id, name, quantity: 1, tagIds: [], groupId, createdAt: new Date() })
const submit = () => screen.getByTestId("item-selector-submit")

beforeEach(() => {
  h.query = ""
  h.items = [item("a", "牛乳"), item("b", "卵"), item("c", "パン"), item("g", "米", "g1")]
  h.createList.mockReset().mockResolvedValue({ id: "list-1" })
  h.push.mockReset()
})
afterEach(cleanup)

describe("リストの作成画面の初めの選択", () => {
  it("itemIds で渡した商品が初めから選ばれている", () => {
    h.query = "itemIds=a,b"
    render(<NewListPage />)
    expect(submit()).toHaveTextContent("2件を")
  })

  it("itemId で渡した商品が初めから選ばれている", () => {
    h.query = "itemId=a"
    render(<NewListPage />)
    expect(submit()).toHaveTextContent("1件を")
  })

  it("一覧にない ID は無視し、作ったリストには一覧にある商品だけが入る", async () => {
    h.query = "itemIds=a,missing"
    render(<NewListPage />)
    expect(submit()).toHaveTextContent("1件を")
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledWith({ name: "買い物リスト", groupId: undefined, itemIds: ["a"] }))
  })

  it("渡した商品を入れたままリストを作る", async () => {
    h.query = "itemIds=a,b&itemId=b"
    render(<NewListPage />)
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledWith({ name: "買い物リスト", groupId: undefined, itemIds: ["a", "b"] }))
    expect(h.push).toHaveBeenCalled()
  })

  it("グループの商品を groupId と一緒に渡すと、そのグループで選ばれている", () => {
    h.query = "itemIds=g&groupId=g1"
    render(<NewListPage />)
    expect(submit()).toHaveTextContent("1件を")
  })

  it("作成画面でグループを変えると前のグループの商品は選んだ状態から外れる", () => {
    h.query = "itemIds=a,b"
    render(<NewListPage />)
    fireEvent.click(screen.getByTestId("switch-g1"))
    expect(submit()).not.toHaveTextContent("件を")
  })
})

/** #260: itemIds の上限と空のリスト（shopping「リストの作成画面の初めの選択」「空のリストの作成」） */
describe("リストの作成画面の上限と空のリスト", () => {
  it("itemIds は重なりを除いた先頭の 500 件だけを使う", async () => {
    h.items = Array.from({ length: 501 }, (_, i) => item(`id-${i}`, `商品${i}`))
    const ids = h.items.map((i) => i.id)
    h.query = `itemIds=${[ids[0], ...ids].join(",")}`
    render(<NewListPage />)
    expect(submit()).toHaveTextContent("500件を")
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledTimes(1))
    const sent = h.createList.mock.calls[0][0].itemIds as string[]
    expect(sent).toHaveLength(500)
    expect(sent).toEqual(ids.slice(0, 500))
    expect(sent).not.toContain("id-500")
  })

  it("見えない文字だけのリスト名では作らず、欄に理由を出す。空白だけなら既定の名前で作る（#299）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    render(<NewListPage />)
    const name = screen.getByTestId("list-name-input")
    fireEvent.change(name, { target: { value: "\u200b" } })
    fireEvent.click(submit())
    await waitFor(() => expect(name).toHaveAccessibleDescription("見えない文字だけのリスト名は使えません"))
    expect(h.createList).not.toHaveBeenCalled()

    fireEvent.change(name, { target: { value: "  " } })
    await waitFor(() => expect(submit()).not.toBeDisabled())
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledWith({ name: "買い物リスト", groupId: undefined, itemIds: [] }))
  })

  it("何も選ばずに空のリストを作る", async () => {
    render(<NewListPage />)
    expect(submit()).toHaveTextContent("空のリストを作成")
    expect(submit()).not.toBeDisabled()
    fireEvent.click(submit())
    await waitFor(() => expect(h.createList).toHaveBeenCalledWith({ name: "買い物リスト", groupId: undefined, itemIds: [] }))
    expect(h.push).toHaveBeenCalledWith(expect.stringContaining("list-1"))
  })
})
