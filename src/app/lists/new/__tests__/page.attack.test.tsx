import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/** 壊しにいく側: /lists/new の itemIds（重複・空・存在しない ID・ほかのグループ・長い値。#256） */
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
vi.mock("@/components/features/groups/GroupSelector", () => ({ GroupSelector: () => null }))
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

async function createdItemIds(query: string): Promise<string[] | undefined> {
  h.query = query
  render(<NewListPage />)
  const button = submit()
  if ((button as HTMLButtonElement).disabled) return undefined
  fireEvent.click(button)
  await waitFor(() => expect(h.createList).toHaveBeenCalled())
  return h.createList.mock.calls[0][0].itemIds
}

beforeEach(() => {
  h.query = ""
  h.items = [item("a", "牛乳"), item("b", "卵"), item("c", "パン"), item("g", "米", "g1")]
  h.createList.mockReset().mockResolvedValue({ id: "list-1" })
  h.push.mockReset()
})
afterEach(cleanup)

describe("/lists/new の itemIds（壊しにいく側）", () => {
  it("同じ ID の重複は 1 件にまとめ、入力の順ではなく一覧にある商品だけが入る", async () => {
    expect(await createdItemIds("itemIds=a,a,b,a,b&itemId=a")).toEqual(["a", "b"])
  })

  it("空の itemIds・カンマだけ・空白だけでは何も選ばれない", () => {
    for (const q of ["itemIds=", "itemIds=,,,", "itemIds=%20,%20%20,", "itemIds", "itemId=", "itemId=%20"]) {
      h.query = q
      const { unmount } = render(<NewListPage />)
      expect(submit()).not.toHaveTextContent("件を")
      unmount()
    }
  })

  it("カンマの前後の空白は取り除いて一致させる", async () => {
    expect(await createdItemIds("itemIds=%20a%20,%20b")).toEqual(["a", "b"])
  })

  it("存在しない ID だけを渡すと何も選ばれず、空のリストのボタンになる", async () => {
    h.query = "itemIds=zzz,yyy"
    render(<NewListPage />)
    expect(submit()).not.toHaveTextContent("件を")
    // #260: 何も選ばれていなければ空のリストを作るボタンになる（押すまで作らない）
    expect(submit()).toHaveTextContent("空のリストを作成")
    expect(h.createList).not.toHaveBeenCalled()
  })

  it("ほかのグループの商品の ID は、個人のリストには入らない", async () => {
    expect(await createdItemIds("itemIds=a,g")).toEqual(["a"])
  })

  it("ほかのグループの商品だけを渡して個人で開くと何も選ばれない", () => {
    h.query = "itemIds=g"
    render(<NewListPage />)
    expect(submit()).not.toHaveTextContent("件を")
  })

  it("大文字小文字だけが違う ID・前方一致の ID は別物として扱う", async () => {
    h.items = [item("abc", "牛乳"), item("ABC", "卵")]
    expect(await createdItemIds("itemIds=Abc,ab,abcd,abc")).toEqual(["abc"])
  })

  it("itemIds を 2 回渡しても、最初の 1 つだけを読む（落ちない）", async () => {
    const ids = await createdItemIds("itemIds=a&itemIds=b")
    expect(ids).toEqual(["a"])
  })

  it("とても長い値（1MB）や大量の ID を渡しても落ちず、一覧にある商品だけが入る", async () => {
    const huge = "x".repeat(1_000_000)
    const many = Array.from({ length: 20_000 }, (_, i) => `id-${i}`).join(",")
    // #260: 先頭の 500 件だけを使うので、後ろの b は入らない
    expect(await createdItemIds(`itemIds=${huge},a,${many},b`)).toEqual(["a"])
  })

  it("大量の ID の前にある商品は入る（#260 の 500 件の上限の内側）", async () => {
    const many = Array.from({ length: 20_000 }, (_, i) => `id-${i}`).join(",")
    expect(await createdItemIds(`itemIds=a,b,${many}`)).toEqual(["a", "b"])
  })

  it("<script> や SQL のような ID は文字として扱い、何も選ばない", () => {
    h.query = `itemIds=${encodeURIComponent("<script>alert(1)</script>")},${encodeURIComponent("' OR 1=1 --")}`
    render(<NewListPage />)
    expect(submit()).not.toHaveTextContent("件を")
    expect(document.body.innerHTML).not.toContain("<script>alert")
  })

  it("itemIds と itemId が重なっても 1 件として数える", () => {
    h.query = "itemIds=a&itemId=a"
    render(<NewListPage />)
    expect(submit()).toHaveTextContent("1件を")
  })
})
