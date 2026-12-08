import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * 「買いたいもの」の選ぶモード（#256。catalog「商品の長押しのヒント」「商品を選ぶモード」「一括の操作の処理中」
 * 「選んだ商品の削除」「…のグループの移動」「…へのタグの一括付け」「一括の操作の一部の失敗」、shopping「選んだ商品からリストを作る」）
 *
 * データのフックはモックにし、一括の操作の中身は useBulkItemActions のテストで確かめる
 */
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
  useListsWithItems: () => ({ lists: [], listItems: [], isLoading: false }),
  useBulkItemActions: () => ({
    deleteItems: h.deleteItems,
    addTags: h.addTags,
    moveItems: h.moveItems,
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
  h.createTag.mockReset()
  h.push.mockReset()
  h.showError.mockReset()
  h.showToast.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("長押しのヒント", () => {
  it("初めて使うときに長押しのヒントを出す", () => {
    render(<HomePage />)
    expect(screen.getByTestId("long-press-hint").textContent).toContain("商品を長押しすると、まとめて選べます")
  })

  it("閉じたヒントは開き直しても出ない", () => {
    const first = render(<HomePage />)
    fireEvent.click(screen.getByRole("button", { name: "ヒントを閉じる" }))
    expect(screen.queryByTestId("long-press-hint")).toBeNull()
    first.unmount()
    render(<HomePage />)
    expect(screen.queryByTestId("long-press-hint")).toBeNull()
  })

  it("一度長押しするとヒントは出なくなる", () => {
    const first = render(<HomePage />)
    longPress("a")
    fireEvent.click(screen.getByTestId("selection-cancel"))
    first.unmount()
    expect(window.localStorage.getItem(LONG_PRESS_HINT_KEY)).toBe("1")
    render(<HomePage />)
    expect(screen.queryByTestId("long-press-hint")).toBeNull()
  })

  it("商品がないときはヒントを出さない", () => {
    h.items = []
    render(<HomePage />)
    expect(screen.queryByTestId("long-press-hint")).toBeNull()
  })
})

describe("商品を選ぶモード", () => {
  it("長押しで選ぶモードに入り長押しした商品が選ばれる", () => {
    render(<HomePage />)
    expect(pressed("a")).toBeNull()
    longPress("a")
    expect(count()).toBe("1 件を選択中")
    expect(pressed("a")).toBe("true")
    expect(pressed("b")).toBe("false")
    expect(isEditOpen()).toBe(false)
  })

  it("選ぶモードでないときのタップは今どおり編集のシートを開く", () => {
    render(<HomePage />)
    tap("a")
    expect(isEditOpen()).toBe(true)
  })

  it("選ぶモードでタップするとほかの商品も選べる", () => {
    render(<HomePage />)
    longPress("a")
    tap("b")
    expect(count()).toBe("2 件を選択中")
    expect(isEditOpen()).toBe(false)
  })

  it("選ぶモードでの長押しも選ぶ・外すを切り替える", () => {
    render(<HomePage />)
    longPress("a")
    longPress("b")
    expect(count()).toBe("2 件を選択中")
    longPress("b")
    expect(count()).toBe("1 件を選択中")
  })

  it("選んだ商品をタップすると外れる", () => {
    render(<HomePage />)
    longPress("a")
    tap("b")
    tap("b")
    expect(count()).toBe("1 件を選択中")
    expect(pressed("a")).toBe("true")
    expect(pressed("b")).toBe("false")
  })

  it("選んだ商品をすべて外すと選ぶモードを抜ける", () => {
    render(<HomePage />)
    longPress("a")
    tap("a")
    expect(screen.queryByTestId("selection-bar")).toBeNull()
  })

  it("選ぶのをやめると何も変えずに選ぶモードを抜け、タップで編集のシートが開く", () => {
    render(<HomePage />)
    longPress("a")
    fireEvent.click(screen.getByRole("button", { name: "選ぶのをやめる" }))
    expect(screen.queryByTestId("selection-bar")).toBeNull()
    expect(h.deleteItems).not.toHaveBeenCalled()
    tap("a")
    expect(isEditOpen()).toBe(true)
  })

  it("Esc キーで選ぶモードを抜ける", () => {
    render(<HomePage />)
    longPress("a")
    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByTestId("selection-bar")).toBeNull()
  })

  it("シートが開いているときの Esc はシートを閉じるだけ", () => {
    render(<HomePage />)
    longPress("a")
    tap("b")
    fireEvent.click(screen.getByTestId("bulk-tag"))
    expect(screen.getByTestId("bulk-tag-sheet")).toBeTruthy()
    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByTestId("bulk-tag-sheet")).toBeNull()
    expect(count()).toBe("2 件を選択中")
  })

  it("選ぶモードでは追加のボタンを出さず、抜けると出る", () => {
    render(<HomePage />)
    expect(screen.getByTestId("fab-add-item")).toBeTruthy()
    longPress("a")
    expect(screen.queryByTestId("fab-add-item")).toBeNull()
    fireEvent.click(screen.getByTestId("selection-cancel"))
    expect(screen.getByTestId("fab-add-item")).toBeTruthy()
  })

  it("絞り込みで一覧から外れた商品は選んだ状態から外す", () => {
    h.items = [item("a", { name: "牛乳" }), item("b", { name: "卵" })]
    render(<HomePage />)
    longPress("a")
    tap("b")
    fireEvent.change(screen.getByTestId("search-input"), { target: { value: "牛乳" } })
    expect(count()).toBe("1 件を選択中")
  })

  it("絞り込みを戻しても外れた商品は選ばれていない", () => {
    h.items = [item("a", { name: "牛乳" }), item("b", { name: "卵" })]
    render(<HomePage />)
    longPress("a")
    tap("b")
    fireEvent.change(screen.getByTestId("search-input"), { target: { value: "牛乳" } })
    fireEvent.click(screen.getByTestId("search-clear"))
    expect(count()).toBe("1 件を選択中")
    expect(pressed("b")).toBe("false")
  })

  it("グループを変えると選ぶモードを抜ける", () => {
    h.user = { id: "u" }
    h.items = [item("a"), item("g", { groupId: "g1" })]
    render(<HomePage />)
    longPress("a")
    fireEvent.click(screen.getByTestId("switch-g1"))
    expect(screen.queryByTestId("selection-bar")).toBeNull()
  })

  it("グループを戻しても選ぶモードに戻らない", () => {
    h.user = { id: "u" }
    h.items = [item("a"), item("g", { groupId: "g1" })]
    render(<HomePage />)
    longPress("a")
    fireEvent.click(screen.getByTestId("switch-g1"))
    fireEvent.click(screen.getByTestId("switch-personal"))
    expect(screen.queryByTestId("selection-bar")).toBeNull()
    expect(pressed("a")).toBeNull()
  })

  it("ゲストにはグループを移動の操作を出さない", () => {
    render(<HomePage />)
    longPress("a")
    expect(screen.queryByTestId("bulk-move")).toBeNull()
  })

  it("ローカルファーストではグループを移動の操作を出さない", () => {
    h.user = { id: "u" }
    h.groups = [{ id: "g1", name: "家族" }]
    h.canMove = false
    render(<HomePage />)
    longPress("a")
    expect(screen.queryByTestId("bulk-move")).toBeNull()
  })

  it("サーバーファーストでも移動先がなければグループを移動を出さない", () => {
    h.user = { id: "u" }
    h.canMove = true
    render(<HomePage />)
    longPress("a")
    expect(screen.queryByTestId("bulk-move")).toBeNull()
  })
})

describe("一括の操作の処理中", () => {
  it("処理中は商品をタップしても編集のシートが開かず、選んだ状態も変わらない", () => {
    const view = render(<HomePage />)
    longPress("a")
    h.isRunning = true
    view.rerender(<HomePage />)
    tap("b")
    longPress("b")
    expect(isEditOpen()).toBe(false)
    expect(count()).toBe("1 件を選択中")
    expect((screen.getByTestId("bulk-delete") as HTMLButtonElement).disabled).toBe(true)
  })

  it("処理中は Esc でも抜けない", () => {
    const view = render(<HomePage />)
    longPress("a")
    h.isRunning = true
    view.rerender(<HomePage />)
    fireEvent.keyDown(window, { key: "Escape" })
    expect(count()).toBe("1 件を選択中")
  })

  it("走っている操作に断られたら（null）、選ぶモードのまま何も知らせない", async () => {
    h.deleteItems.mockResolvedValue(null)
    render(<HomePage />)
    longPress("a")
    fireEvent.click(screen.getByTestId("bulk-delete"))
    fireEvent.click(screen.getByRole("button", { name: "削除する" }))
    await flush()
    expect(count()).toBe("1 件を選択中")
    expect(h.showError).not.toHaveBeenCalled()
  })
})

describe("選んだ商品の削除", () => {
  it("確認してから選んだ商品を削除する", async () => {
    render(<HomePage />)
    longPress("a")
    tap("b")
    fireEvent.click(screen.getByTestId("bulk-delete"))
    expect(screen.getByText("商品を削除")).toBeTruthy()
    expect(screen.getByText("選んだ 2 件の商品を削除しますか？")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "削除する" }))
    await flush()
    expect(h.deleteItems).toHaveBeenCalledWith(["a", "b"])
    expect(screen.queryByTestId("selection-bar")).toBeNull()
  })

  it("すべて成功したら失敗のトーストは出さない", async () => {
    render(<HomePage />)
    longPress("a")
    fireEvent.click(screen.getByTestId("bulk-delete"))
    fireEvent.click(screen.getByRole("button", { name: "削除する" }))
    await flush()
    expect(h.showError).not.toHaveBeenCalled()
    expect(h.showToast).not.toHaveBeenCalled()
  })

  it("削除の確認をキャンセルすると何も消さない", () => {
    render(<HomePage />)
    longPress("a")
    tap("b")
    fireEvent.click(screen.getByTestId("bulk-delete"))
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }))
    expect(h.deleteItems).not.toHaveBeenCalled()
    expect(count()).toBe("2 件を選択中")
  })

  it("一部の商品の削除に失敗したら件数を知らせて選ぶモードを抜ける", async () => {
    h.deleteItems.mockResolvedValue({ failed: 1 })
    render(<HomePage />)
    longPress("a")
    fireEvent.click(screen.getByTestId("bulk-delete"))
    fireEvent.click(screen.getByRole("button", { name: "削除する" }))
    await flush()
    expect(h.showError).toHaveBeenCalledWith("1 件の商品を削除できませんでした")
    expect(screen.queryByTestId("selection-bar")).toBeNull()
  })
})

describe("選んだ商品のタグの一括付け", () => {
  it("選んだ商品にタグをまとめてつける", async () => {
    h.tags = [{ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() }]
    h.items = [item("a", { tagIds: ["x"], memo: "メモ", quantity: 3 }), item("b")]
    render(<HomePage />)
    longPress("a")
    tap("b")
    fireEvent.click(screen.getByTestId("bulk-tag"))
    fireEvent.click(screen.getByTestId("bulk-tag-option-t"))
    fireEvent.click(screen.getByTestId("bulk-tag-apply"))
    await flush()
    expect(h.addTags).toHaveBeenCalledWith(
      [expect.objectContaining({ id: "a", tagIds: ["x"], memo: "メモ", quantity: 3 }), expect.objectContaining({ id: "b" })],
      ["t"]
    )
    expect(screen.queryByTestId("selection-bar")).toBeNull()
  })

  it("一部の商品のタグ付けに失敗したら件数を知らせる", async () => {
    h.tags = [{ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() }]
    h.addTags.mockResolvedValue({ failed: 1 })
    render(<HomePage />)
    longPress("a")
    fireEvent.click(screen.getByTestId("bulk-tag"))
    fireEvent.click(screen.getByTestId("bulk-tag-option-t"))
    fireEvent.click(screen.getByTestId("bulk-tag-apply"))
    await flush()
    expect(h.showError).toHaveBeenCalledWith("1 件の商品にタグをつけられませんでした")
  })
})

describe("選んだ商品のグループの移動", () => {
  beforeEach(() => {
    h.user = { id: "u" }
    h.canMove = true
    h.groups = [{ id: "g1", name: "家族" }]
    h.tags = [{ id: "s-veg", name: "野菜", createdAt: new Date(), updatedAt: new Date() }]
  })

  async function moveTo(target: string) {
    fireEvent.click(screen.getByTestId("bulk-move"))
    fireEvent.click(screen.getByTestId(`move-target-${target}`))
    await flush()
  }

  it("選んだ商品を別のグループに移し、選ぶモードを抜ける", async () => {
    render(<HomePage />)
    longPress("a")
    tap("b")
    await moveTo("g1")
    expect(h.moveItems).toHaveBeenCalledWith([expect.objectContaining({ id: "a" }), expect.objectContaining({ id: "b" })], {
      sourceTags: h.tags,
      targetGroupId: "g1",
    })
    expect(screen.queryByTestId("selection-bar")).toBeNull()
    expect(h.showError).not.toHaveBeenCalled()
  })

  it("一部の商品の移動に失敗したら件数を知らせる", async () => {
    h.moveItems.mockResolvedValue({ failed: 1, leftBehind: 0 })
    render(<HomePage />)
    longPress("a")
    await moveTo("g1")
    expect(h.showError).toHaveBeenCalledWith("1 件の商品を移動できませんでした")
  })

  it("移動先にできて元を消せなかったら別の文言で知らせる（もう一度は勧めない）", async () => {
    h.moveItems.mockResolvedValue({ failed: 0, leftBehind: 1 })
    render(<HomePage />)
    longPress("a")
    await moveTo("g1")
    expect(h.showToast).toHaveBeenCalledWith({
      tone: "error",
      message: "1 件の商品は移動先にできましたが、元の商品を消せませんでした",
    })
    expect(h.showError).not.toHaveBeenCalled()
  })

  it("両方の失敗があれば 1 つの知らせにまとめる", async () => {
    h.moveItems.mockResolvedValue({ failed: 2, leftBehind: 1 })
    render(<HomePage />)
    longPress("a")
    await moveTo("g1")
    expect(h.showToast).toHaveBeenCalledWith({
      tone: "error",
      message: "2 件の商品を移動できませんでした。1 件の商品は移動先にできましたが、元の商品を消せませんでした",
    })
  })
})

describe("選んだ商品からリストを作る", () => {
  it("選んだ商品を渡してリストの作成画面を開く", () => {
    render(<HomePage />)
    longPress("a")
    tap("b")
    fireEvent.click(screen.getByTestId("bulk-create-list"))
    expect(h.push).toHaveBeenCalledWith("/lists/new?itemIds=a,b")
    expect(screen.queryByTestId("selection-bar")).toBeNull()
  })

  it("グループの商品を選んだときはグループも渡す", () => {
    h.user = { id: "u" }
    h.initialGroupId = "g1"
    h.items = [item("a", { groupId: "g1" })]
    render(<HomePage />)
    longPress("a")
    fireEvent.click(screen.getByTestId("bulk-create-list"))
    expect(h.push).toHaveBeenCalledWith("/lists/new?itemIds=a&groupId=g1")
  })
})

describe("「買いたいもの」の用語と数量（#264）", () => {
  it("商品の追加と編集のシートは商品と呼ぶ", () => {
    h.items = [item("a", { name: "牛乳" })]
    render(<HomePage />)
    fireEvent.click(screen.getByRole("button", { name: "商品を追加" }))
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(screen.getByTestId("bottom-sheet-title")).toHaveTextContent("商品を追加")
    cleanup()

    render(<HomePage />)
    tap("a")
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(screen.getByTestId("bottom-sheet-title")).toHaveTextContent("商品を編集")
  })

  it("絞り込みで 0 件のときは該当する商品がありませんと出す", () => {
    h.items = [item("a", { name: "牛乳" })]
    render(<HomePage />)
    fireEvent.change(screen.getByPlaceholderText("検索..."), { target: { value: "パン" } })
    expect(screen.getByText("該当する商品がありません")).toBeInTheDocument()
    expect(screen.queryByText(/アイテム/)).toBeNull()
  })

  it("買いたいものの一覧では数量を×で出す", () => {
    h.items = [item("a", { name: "パン", quantity: 3 })]
    render(<HomePage />)
    expect(screen.getByTestId("item-card-a")).toHaveTextContent("×3")
    expect(screen.getByTestId("item-card-a")).not.toHaveTextContent("x3")
  })
})
