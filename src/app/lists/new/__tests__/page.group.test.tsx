import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/** URL の groupId で開いたリストの作成画面の、作る先のグループ（#388） */
type Item = { id: string; name: string; quantity: number; tagIds: string[]; groupId?: string; createdAt: Date }
const h = vi.hoisted(() => ({
  query: "",
  user: null as null | { id: string },
  groups: { groups: [] as { id: string; name: string }[], isLoading: false, isUnknown: false },
  contextGroupId: undefined as string | undefined,
  setContextGroupId: vi.fn(),
  createList: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.query),
}))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: h.user }) }))
vi.mock("@/contexts/GroupContext", () => ({
  useGroup: () => ({ selectedGroupId: h.contextGroupId, setSelectedGroupId: h.setContextGroupId }),
}))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: vi.fn(), showToast: vi.fn() }) }))
vi.mock("@/hooks/data", () => {
  const items: Item[] = [
    { id: "mine", name: "牛乳", quantity: 1, tagIds: [], createdAt: new Date(0) },
    { id: "ours", name: "米", quantity: 1, tagIds: [], groupId: "g1", createdAt: new Date(0) },
  ]
  return {
    useGroups: () => h.groups,
    useItems: ({ groupId }: { groupId?: string }) => ({ items: items.filter((i) => i.groupId === groupId), isLoading: false }),
    useTags: () => ({ tags: [], isLoading: false }),
    useListMutations: () => ({ createList: h.createList }),
    useTagMutations: () => ({ createTag: vi.fn() }),
  }
})

import NewListPage from "../page"

const FAMILY = { id: "g1", name: "家族" }
const loaded = (...groups: (typeof FAMILY)[]) => ({ groups, isLoading: false, isUnknown: false })
const loading = { groups: [], isLoading: true, isUnknown: false }
const createdGroupId = async () => {
  fireEvent.click(screen.getByTestId("item-selector-submit"))
  await waitFor(() => expect(h.createList).toHaveBeenCalledTimes(1))
  return h.createList.mock.calls[0][0].groupId
}

beforeEach(() => {
  h.query = "groupId=g1"
  h.user = { id: "u" }
  h.groups = loaded(FAMILY)
  h.contextGroupId = undefined
  h.setContextGroupId.mockReset()
  h.createList.mockReset().mockResolvedValue({ id: "list-1" })
})
afterEach(cleanup)

describe("URL の groupId で開いたリストの作成画面", () => {
  it("所属しているグループなら、そのグループに作り、選んでいるグループもそろえる", async () => {
    render(<NewListPage />)
    expect(await createdGroupId()).toBe("g1")
    expect(h.setContextGroupId).toHaveBeenLastCalledWith("g1")
  })

  it("ゲストは、グループを使わず個人に作る", async () => {
    h.user = null
    h.groups = loaded()
    render(<NewListPage />)
    expect(await createdGroupId()).toBeUndefined()
  })

  it("所属していないグループは使わず、個人の商品を出して個人に作る", async () => {
    h.query = "groupId=other&itemIds=mine"
    render(<NewListPage />)
    expect(screen.getByTestId("item-selector-submit")).toHaveTextContent("1件を")
    expect(await createdGroupId()).toBeUndefined()
    expect(h.setContextGroupId).not.toHaveBeenCalledWith("other")
  })

  it("グループの一覧を読み終えるまでは決めず、作らせない。所属していれば、そのグループに作る", async () => {
    h.query = "groupId=g1&itemIds=ours"
    h.groups = loading
    const { rerender } = render(<NewListPage />)
    expect(screen.queryByTestId("item-selector-submit")).toBeNull()
    expect(h.setContextGroupId).not.toHaveBeenCalled()

    h.groups = loaded(FAMILY)
    rerender(<NewListPage />)
    expect(screen.getByTestId("item-selector-submit")).toHaveTextContent("1件を")
    expect(await createdGroupId()).toBe("g1")
  })

  it("一度読み終えた後にグループの一覧を読み直しても、書きかけの入力を消さず、グループも変えない", async () => {
    const { rerender } = render(<NewListPage />)
    fireEvent.change(screen.getByTestId("list-name-input"), { target: { value: "週末" } })
    h.groups = loading
    rerender(<NewListPage />)
    expect(screen.getByTestId("list-name-input")).toHaveValue("週末")
    expect(await createdGroupId()).toBe("g1")
  })

  it("グループの一覧を取れなかったときは、所属していないと決めない", async () => {
    h.groups = { groups: [], isLoading: false, isUnknown: true }
    render(<NewListPage />)
    expect(await createdGroupId()).toBe("g1")
  })

  it("グループを選び直したら、選んだほうに作り、URL のグループに戻さない", async () => {
    render(<NewListPage />)
    fireEvent.click(screen.getByRole("button", { name: "個人" }))
    expect(h.setContextGroupId).toHaveBeenLastCalledWith(undefined)
    expect(await createdGroupId()).toBeUndefined()
  })

  it("URL に groupId がなければ、選んでいるグループに作り、選んでいるグループには触らない", async () => {
    h.query = ""
    h.contextGroupId = "g1"
    render(<NewListPage />)
    expect(await createdGroupId()).toBe("g1")
    expect(h.setContextGroupId).not.toHaveBeenCalled()
  })
})
