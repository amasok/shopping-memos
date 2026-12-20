import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * 「買いたいもの」の選ぶモード（#256。catalog「商品の長押しのヒント」「商品を選ぶモード」「一括の操作の処理中」
 * 「選んだ商品の削除」「…のグループの移動」「…へのタグの一括付け」「一括の操作の一部の失敗」、shopping「選んだ商品からリストを作る」）
 *
 * データのフックはモックにし、一括の操作の中身は useBulkItemActions のテストで確かめる
 */
type List = { id: string; name: string; groupId?: string; status: "in_progress" | "completed" }
type Item = { id: string; name: string; quantity: number; memo?: string; tagIds: string[]; groupId?: string; createdAt: Date }
const h = vi.hoisted(() => ({
  user: null as null | { id: string },
  initialGroupId: undefined as string | undefined,
  items: [] as Item[],
  tags: [] as Array<{ id: string; name: string; groupId?: string; createdAt: Date; updatedAt: Date }>,
  groups: [] as Array<{ id: string; name: string }>,
  canMove: false,
  isRunning: false,
  deleteItems: vi.fn(),
  addTags: vi.fn(),
  moveItems: vi.fn(),
  addToList: vi.fn(),
  lists: [] as List[],
  listItems: [] as Array<{ id: string; listId: string; name: string; quantity: number; tagIds: string[]; checked: boolean }>,
  createTag: vi.fn(),
  push: vi.fn(),
  showError: vi.fn(),
  showToast: vi.fn(),
}))

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: h.push }) }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/auth/LoginPromotionBanner", () => ({ LoginPromotionBanner: () => null }))
vi.mock("@/components/features/items/ItemForm", () => ({ ItemForm: () => <div data-testid="item-form" /> }))
vi.mock("@/components/features/groups/GroupSelector", () => ({
  GroupSelector: ({ onGroupChange }: { onGroupChange: (id: string | undefined) => void }) => (
    <div>
      <button type="button" data-testid="switch-personal" onClick={() => onGroupChange(undefined)} />
      <button type="button" data-testid="switch-g1" onClick={() => onGroupChange("g1")} />
    </div>
  ),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: h.user }) }))
vi.mock("@/contexts/GroupContext", async () => {
  const { useState } = await import("react")
  return {
    useGroup: () => {
      const [selectedGroupId, setSelectedGroupId] = useState(h.initialGroupId)
      return { selectedGroupId, setSelectedGroupId }
    },
  }
})
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: h.showError, showToast: h.showToast }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: h.groups, isLoading: false }),
  useItems: ({ groupId }: { groupId?: string }) => ({ items: h.items.filter((i) => i.groupId === groupId), isLoading: false }),
  useTags: ({ groupId }: { groupId?: string }) => ({ tags: h.tags.filter((t) => t.groupId === groupId), isLoading: false }),
  // 本物のフックと同じく、渡されたスコープ（groupId）と status で絞る（#293）
  useListsWithItems: (options: { groupId?: string; status?: string; includeCompleted?: boolean } = {}) => {
    if (!("groupId" in options)) throw new Error("useListsWithItems には表示中のスコープを渡す")
    const lists = h.lists.filter(
      (l) =>
        l.groupId === options.groupId &&
        (options.status ? l.status === options.status : options.includeCompleted || l.status === "in_progress")
    )
    return { lists, listItems: h.listItems.filter((li) => lists.some((l) => l.id === li.listId)), isLoading: false }
  },
  useBulkItemActions: () => ({
    deleteItems: h.deleteItems,
    addTags: h.addTags,
    moveItems: h.moveItems,
    addToList: h.addToList,
    canMove: h.canMove,
    isRunning: h.isRunning,
  }),
  useTagMutations: () => ({ createTag: h.createTag }),
}))

import HomePage from "../page"
import { LONG_PRESS_HINT_KEY } from "@/hooks/useLongPressHint"

const item = (id: string, extra: Partial<Item> = {}): Item => ({
  id,
  name: `商品${id}`,
  quantity: 1,
  tagIds: [],
  createdAt: new Date(),
  ...extra,
})
const touch = { pointerType: "touch", button: 0, clientX: 10, clientY: 10 }

const card = (id: string) => within(screen.getByTestId(`item-card-${id}`)).getByRole("button")

function longPress(id: string) {
  const el = card(id)
  fireEvent.pointerDown(el, touch)
  act(() => {
    vi.advanceTimersByTime(500)
  })
  fireEvent.pointerUp(el, touch)
  fireEvent.click(el)
}

function tap(id: string) {
  const el = card(id)
  fireEvent.pointerDown(el, touch)
  fireEvent.pointerUp(el, touch)
  fireEvent.click(el)
}

const isEditOpen = () => screen.queryByTestId("item-form") !== null
const count = () => screen.queryByTestId("selection-count")?.textContent ?? null
const pressed = (id: string) => card(id).getAttribute("aria-pressed")

async function flush() {
  await act(async () => {
    await Promise.resolve()
  })
}

beforeAll(() => {
  // jsdom の <dialog> は showModal / close を持たないことがあるので、開閉だけを再現する（ConfirmDialog 用）
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: () => void }
  proto.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "")
  }
  proto.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open")
  }
})

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  h.user = null
  h.initialGroupId = undefined
  h.items = [item("a"), item("b"), item("c")]
  h.tags = []
  h.groups = []
  h.canMove = false
  h.isRunning = false
  h.deleteItems.mockReset().mockResolvedValue({ failed: 0 })
  h.addTags.mockReset().mockResolvedValue({ failed: 0 })
  h.moveItems.mockReset().mockResolvedValue({ failed: 0, leftBehind: 0 })
  h.addToList.mockReset().mockImplementation(async (_listId: string, ids: string[]) => ({ done: ids, failed: false }))
  h.lists = []
  h.listItems = []
  h.createTag.mockReset()
  h.push.mockReset()
  h.showError.mockReset()
  h.showToast.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("リストに追加の攻撃（#293）", () => {
  const sheetOpen = () => screen.queryByTestId("add-to-list-targets") !== null
  const closeAnimation = () =>
    act(() => {
      vi.advanceTimersByTime(300)
    })
  beforeEach(() => {
    h.lists = [{ id: "p1", name: "個人", status: "in_progress" }]
  })

  function open(...ids: string[]) {
    longPress(ids[0])
    for (const id of ids.slice(1)) tap(id)
    fireEvent.click(screen.getByTestId("bulk-add-to-list"))
  }

  it("処理中は商品をタップしても選んだ状態が変わらない", async () => {
    let release!: (v: { done: string[]; failed: boolean }) => void
    h.addToList.mockImplementationOnce(() => new Promise((r) => (release = r)))
    const view = render(<HomePage />)
    open("a", "b")
    fireEvent.click(screen.getByTestId("add-to-list-target-p1"))
    h.isRunning = true
    view.rerender(<HomePage />)
    closeAnimation()
    expect(pressed("c")).toBe("false")
    tap("c")
    expect(pressed("c")).toBe("false")
    expect(count()).toBe("2 件を選択中")
    h.isRunning = false
    await act(async () => {
      release({ done: ["a", "b"], failed: false })
    })
  })

  it("処理中はバーのほかのボタンと追加先のボタンを押せない", () => {
    const view = render(<HomePage />)
    open("a")
    h.isRunning = true
    view.rerender(<HomePage />)
    expect((screen.getByTestId("add-to-list-target-p1") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId("add-to-list-target-p1"))
    expect(h.addToList).not.toHaveBeenCalled()
  })

  it("失敗を 2 回続けても、押し直すたびに残りだけを送り、成功したら抜ける", async () => {
    h.addToList
      .mockResolvedValueOnce({ done: ["a"], failed: true })
      .mockResolvedValueOnce({ done: ["b"], failed: true })
    render(<HomePage />)
    open("a", "b", "c")
    for (let i = 0; i < 3; i++) {
      fireEvent.click(screen.getByTestId("add-to-list-target-p1"))
      await flush()
    }
    expect(h.addToList.mock.calls.map((c) => c[1])).toEqual([["a", "b", "c"], ["b", "c"], ["c"]])
    expect(count()).toBeNull()
    closeAnimation()
    expect(sheetOpen()).toBe(false)
    expect(h.showError).toHaveBeenCalledTimes(2)
  })

  it("失敗してシートが開いたまま、残りの商品が一覧から消えたら、選ぶモードとシートを抜ける", async () => {
    h.addToList.mockResolvedValueOnce({ done: ["a"], failed: true })
    const view = render(<HomePage />)
    open("a", "b")
    fireEvent.click(screen.getByTestId("add-to-list-target-p1"))
    await flush()
    h.items = [item("a"), item("c")]
    view.rerender(<HomePage />)
    closeAnimation()
    expect(count()).toBeNull()
    expect(sheetOpen()).toBe(false)
  })

  it("選んだ商品の一部が消えた状態でリストを選ぶと、残った商品だけを送る", async () => {
    const view = render(<HomePage />)
    open("a", "b")
    h.items = [item("a"), item("c")]
    view.rerender(<HomePage />)
    fireEvent.click(screen.getByTestId("add-to-list-target-p1"))
    await flush()
    expect(h.addToList).toHaveBeenCalledWith("p1", ["a"])
  })

  it("シートを開いたままグループを変えると、選ぶモードもシートも抜け、戻っても開かない", () => {
    h.user = { id: "u" }
    h.groups = [{ id: "g1", name: "G" }]
    render(<HomePage />)
    open("a")
    fireEvent.click(screen.getByTestId("switch-g1"))
    closeAnimation()
    expect(count()).toBeNull()
    expect(sheetOpen()).toBe(false)
    fireEvent.click(screen.getByTestId("switch-personal"))
    closeAnimation()
    expect(sheetOpen()).toBe(false)
    expect(count()).toBeNull()
  })

  it("失敗のあと、リストが 0 件になっても選んだ商品は変わらずバーは壊れない", async () => {
    h.addToList.mockResolvedValueOnce({ done: [], failed: true })
    const view = render(<HomePage />)
    open("a")
    fireEvent.click(screen.getByTestId("add-to-list-target-p1"))
    await flush()
    h.lists = []
    view.rerender(<HomePage />)
    expect(count()).toBe("1 件を選択中")
    expect(screen.queryByTestId("bulk-add-to-list")).toBeNull()
  })
})
