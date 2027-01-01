import "fake-indexeddb/auto"
import { StrictMode, type ReactNode } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createClock } from "@/infrastructure/local/clock"
import { ShoppingMemosDB, db as guestDb, type ShoppingList } from "@/lib/db"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { clipPastedText, PASTE_LIMITS, type ClippedText } from "@/shared/schemas/pasteLimits"
import { newValueKey } from "@/test/valueKey"

/** まとめて追加の画面（#493。openspec の shopping・share-in）。端末の DB は本物（fake-indexeddb）を使う */
const state = vi.hoisted(() => ({
  user: null as null | { id: string },
  isMergeCompleted: false,
  selectedGroupId: undefined as string | undefined,
  groups: [] as { id: string; name: string }[],
  isGroupsLoading: false,
  engine: null as null | { getClock: () => unknown },
  sealingKey: undefined as undefined | (() => unknown),
  groupKeys: undefined as unknown,
  lastSyncAt: null as Date | null,
  userDb: null as unknown,
  query: "",
  replace: vi.fn(),
  showToast: vi.fn(),
  showError: vi.fn(),
  takeSharedText: vi.fn(),
  setGroup: vi.fn(),
}))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: state.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(state.query),
}))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/lib/sw/takeSharedText", () => ({ takeSharedText: state.takeSharedText }))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showToast: state.showToast, showError: state.showError }) }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user, isLoading: false }) }))
vi.mock("@/contexts/GroupContext", () => ({
  useGroup: () => ({ selectedGroupId: state.selectedGroupId, setSelectedGroupId: state.setGroup }),
}))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({
    engine: state.engine,
    sealingKey: state.sealingKey,
    openKey: state.sealingKey,
    groupKeys: state.groupKeys,
    requestSync: () => {},
    lastSyncAt: state.lastSyncAt,
  }),
}))
vi.mock("@/lib/db/provider", () => ({ useDB: () => ({ isReady: true }) }))
vi.mock("@/lib/db/userDb", () => ({ getUserDb: () => state.userDb }))
vi.mock("@/hooks/data/useGroups", () => ({
  useGroups: () => ({ groups: state.groups, isLoading: state.isGroupsLoading, isUnknown: false }),
  useGroup: vi.fn(),
}))

import PastePage from "../page"

const USER = { id: "11111111-1111-4111-8111-111111111111" }
const G = { id: "22222222-2222-4222-8222-222222222222", name: "家族" }
let userDb: ShoppingMemosDB
let lastTime = 0

async function addList(db: ShoppingMemosDB, name: string, { groupId, items = [] }: { groupId?: string; items?: string[] } = {}) {
  const at = new Date(++lastTime)
  const list: ShoppingList = { id: crypto.randomUUID(), name, status: "in_progress", groupId, createdAt: at }
  await db.lists.add(list)
  await db.listItems.bulkAdd(
    items.map((item) => ({
      id: crypto.randomUUID(), listId: list.id, name: item, quantity: 1, tagIds: [], groupId, checked: false, createdAt: at, updatedAt: at,
    }))
  )
  return list
}
function login() {
  state.user = USER
  state.isMergeCompleted = true
  state.engine = { getClock: () => createClock(0) }
  state.lastSyncAt = new Date()
}

const textarea = () => screen.getByTestId<HTMLTextAreaElement>("paste-text")
const submit = () => screen.getByTestId<HTMLButtonElement>("paste-submit")
const paste = (text: string) => {
  fireEvent.change(textarea(), { target: { value: text } })
  fireEvent.click(screen.getByTestId("paste-parse"))
}
const row = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name })
const target = (id: string) => screen.findByTestId<HTMLInputElement>(`paste-target-${id}`)
const rowNames = () => screen.getAllByTestId("paste-row").map((li) => within(li).getByRole("checkbox").closest("label")?.textContent)
/** 共有で開いた画面にする。answer は Service Worker の答え */
function openShared(answer: ClippedText | null) {
  state.query = "from=share"
  window.history.replaceState(null, "", "/lists/paste?from=share")
  state.takeSharedText.mockResolvedValueOnce(answer).mockResolvedValue(null)
}

beforeEach(async () => {
  Object.assign(state, {
    user: null, isMergeCompleted: false, selectedGroupId: undefined, groups: [], isGroupsLoading: false, engine: null,
    sealingKey: undefined, groupKeys: undefined, lastSyncAt: null, query: "",
  })
  for (const fn of [state.replace, state.showToast, state.showError, state.takeSharedText, state.setGroup]) fn.mockReset()
  userDb = new ShoppingMemosDB(`paste-${crypto.randomUUID()}`)
  state.userDb = userDb
  await Promise.all([guestDb.lists.clear(), guestDb.listItems.clear(), guestDb.items.clear(), guestDb.syncQueue.clear()])
  window.history.replaceState(null, "", "/lists/paste")
})
afterEach(async () => {
  cleanup()
  act(() => keyVault.clear())
  vi.restoreAllMocks()
  await userDb.delete()
})

describe("貼り付けて並べる", () => {
  it("1 行ずつ選ばれた状態で並び、まだ何も足さない", async () => {
    render(<PastePage />)
    expect(textarea().value).toBe("")
    paste("牛乳\n卵")
    await target("new")
    expect(rowNames()).toEqual(["牛乳", "卵"])
    expect([row("牛乳").checked, row("卵").checked]).toEqual([true, true])
    expect(submit()).toHaveTextContent("2件を追加")
    expect([await guestDb.lists.count(), await guestDb.items.count()]).toEqual([0, 0])
    expect(state.takeSharedText).not.toHaveBeenCalled()
  })

  it("文を直して並べ直す", async () => {
    render(<PastePage />)
    paste("牛乳")
    fireEvent.click(screen.getByTestId("paste-edit"))
    expect(textarea().value).toBe("牛乳")
    paste("豆乳")
    expect(rowNames()).toEqual(["豆乳"])
  })

  it("並べる行がなければ、欄を出したまま知らせる", () => {
    render(<PastePage />)
    paste(" \n\n")
    expect(screen.getByText("追加できる行がありません")).toBeInTheDocument()
    expect(textarea()).toBeInTheDocument()
  })

  it("長すぎる文と 100 行を超えた文は、途中までと知らせる", () => {
    render(<PastePage />)
    paste("牛乳\n" + "あ".repeat(PASTE_LIMITS.textLength))
    expect(screen.getByText("文が長いため、途中までを並べています")).toBeInTheDocument()
    expect(rowNames()).toEqual(["牛乳"])
    fireEvent.click(screen.getByTestId("paste-edit"))
    paste(Array.from({ length: 101 }, (_, i) => `商品${i}`).join("\n"))
    expect(screen.getByText("100 行までです。残りは分けて追加してください")).toBeInTheDocument()
    expect(rowNames()).toHaveLength(100)
  })

  it("リンクだけの行と長すぎる行は、理由を出して選べない。タグの形の文は文字のまま出し、通信もしない", () => {
    const fetch_ = vi.spyOn(globalThis, "fetch")
    const { container } = render(<PastePage />)
    const tag = "<img src=x onerror=alert(1)>"
    const long = "あ".repeat(101)
    paste(["https://example.com/recipe", long, tag].join("\n"))
    expect(row("https://example.com/recipe")).toBeDisabled()
    expect(row("https://example.com/recipe")).toHaveAccessibleDescription("リンクだけの行は追加できません")
    expect(row(long)).toBeDisabled()
    expect(row(long)).toHaveAccessibleDescription("商品名は 100 文字までです")
    expect(rowNames()[2]).toBe(tag)
    expect(container.querySelector("img, a, script, iframe")).toBeNull()
    expect(submit()).toHaveTextContent("1件を追加")
    expect(fetch_).not.toHaveBeenCalled()
  })
})

describe("共有で受け取る", () => {
  it("StrictMode でも 1 回だけ尋ね、断りを付けて並べ、URL から from を外す。まだ何も足さない", async () => {
    openShared(clipPastedText("牛乳"))
    render(<PastePage />, { wrapper: StrictMode })
    expect(screen.getByRole("status", { name: "読み込み中" })).toBeInTheDocument()
    expect(await screen.findByText("ほかのアプリやサイトから受け取った文です。確かめてから追加してください")).toBeInTheDocument()
    expect(rowNames()).toEqual(["牛乳"])
    expect(state.takeSharedText).toHaveBeenCalledTimes(1)
    expect(window.location.pathname + window.location.search).toBe("/lists/paste")
    expect(await guestDb.lists.count()).toBe(0)
  })

  it("受け取れなければ、貼り付けを案内する", async () => {
    openShared(null)
    render(<PastePage />)
    expect(
      await screen.findByText("共有された文を受け取れませんでした。もう一度共有するか、ここに貼り付けてください")
    ).toBeInTheDocument()
    expect(window.location.search).toBe("")
    paste("卵")
    expect(rowNames()).toEqual(["卵"])
  })

  it("並べる行がなければ、文を欄に入れて知らせる", async () => {
    openShared(clipPastedText("  \n "))
    render(<PastePage />)
    expect(await screen.findByText("追加できる行がありません")).toBeInTheDocument()
    expect(textarea().value).toBe("  \n ")
  })

  it("長すぎる文は途中までと知らせ、直す欄に切れた行を残さない", async () => {
    openShared(clipPastedText("牛乳\n" + "あ".repeat(PASTE_LIMITS.textLength)))
    render(<PastePage />)
    expect(await screen.findByText("文が長いため、途中までを並べています")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("paste-edit"))
    expect(textarea().value).toBe("牛乳")
  })

  it("1 行だけで長すぎる文は、切れた行を欄に戻さない（並べ直しても商品にならない）", async () => {
    openShared(clipPastedText("あ".repeat(50) + " ".repeat(PASTE_LIMITS.textLength)))
    render(<PastePage />)
    expect(await screen.findByText("追加できる行がありません")).toBeInTheDocument()
    expect(textarea().value).toBe("")
  })

  it("待っている間にほかの画面へ移ったら、その画面の URL を変えない", async () => {
    openShared(null)
    let answer: (shared: null) => void = () => {}
    state.takeSharedText.mockReset().mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { unmount } = render(<PastePage />)
    unmount()
    window.history.replaceState(null, "", "/history?completed=x")
    await act(async () => answer(null))
    expect(window.location.pathname + window.location.search).toBe("/history?completed=x")
  })
})

describe("追加先", () => {
  it("進行中のリストが 1 つなら選んでおき、リストにある商品の行は外しておく（選べば足せる）", async () => {
    const list = await addList(guestDb, "週末", { items: ["牛乳"] })
    render(<PastePage />)
    paste("牛乳\n卵")
    expect((await target(list.id)).checked).toBe(true)
    await waitFor(() => expect(row("牛乳")).toHaveAccessibleDescription("リストにあります"))
    expect([row("牛乳").checked, row("卵").checked]).toEqual([false, true])
    fireEvent.click(row("牛乳"))
    expect(submit()).toHaveTextContent("2件を追加")
  })

  it("2 つ以上なら選ぶまで追加できず、自分で変えた行は追加先を変えても変わらない", async () => {
    const a = await addList(guestDb, "週末", { items: ["牛乳"] })
    const b = await addList(guestDb, "薬局")
    render(<PastePage />)
    paste("牛乳\n卵")
    await target(a.id)
    expect(submit()).toHaveTextContent("追加先を選んでください")
    expect(submit()).toBeDisabled()
    fireEvent.click(await target(a.id))
    await waitFor(() => expect(row("牛乳").checked).toBe(false))
    fireEvent.click(row("卵"))
    fireEvent.click(await target(b.id))
    expect([row("牛乳").checked, row("卵").checked]).toEqual([true, false])
  })

  it.each([0, 1])("選んだリストが消えて残りが %d 個になっても、別の追加先に変えない", async (rest) => {
    const list = await addList(guestDb, "週末")
    render(<PastePage />)
    paste("牛乳")
    expect((await target(list.id)).checked).toBe(true)
    if (rest) await act(async () => void (await addList(guestDb, "薬局")))
    await act(async () => void (await guestDb.lists.update(list.id, { status: "completed" })))
    await waitFor(() => expect(submit()).toHaveTextContent("追加先を選んでください"))
    expect(submit()).toBeDisabled()
    expect(screen.getAllByRole<HTMLInputElement>("radio").filter((radio) => radio.checked)).toEqual([])
    expect(rowNames()).toEqual(["牛乳"])
  })

  it("グループを変えると、そのグループのリストから選び直す", async () => {
    login()
    state.groups = [G]
    const mine = await addList(userDb, "個人")
    const ours = await addList(userDb, "家族の買い物", { groupId: G.id })
    const view = render(<PastePage />)
    paste("牛乳")
    expect((await target(mine.id)).checked).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: G.name }))
    expect(state.setGroup).toHaveBeenCalledWith(G.id)
    state.selectedGroupId = G.id
    view.rerender(<PastePage />)
    expect((await target(ours.id)).checked).toBe(true)
    expect(screen.queryByTestId(`paste-target-${mine.id}`)).toBeNull()
  })

  it("所属していないグループを選んでいたら、個人に入れる", async () => {
    login()
    state.selectedGroupId = G.id
    const mine = await addList(userDb, "個人")
    render(<PastePage />)
    paste("牛乳")
    expect((await target(mine.id)).checked).toBe(true)
  })
})

describe("グループと同期の変わり目", () => {
  it("並べた後にグループから外れたら、個人のリストを自動で選ばない", async () => {
    login()
    state.groups = [G]
    state.selectedGroupId = G.id
    const mine = await addList(userDb, "個人")
    const ours = await addList(userDb, "家族の買い物", { groupId: G.id })
    const view = render(<PastePage />)
    paste("牛乳")
    expect((await target(ours.id)).checked).toBe(true)
    // GroupContext は、外れたグループの選択を個人に戻す
    state.groups = []
    state.selectedGroupId = undefined
    view.rerender(<PastePage />)
    expect((await target(mine.id)).checked).toBe(false)
    expect(submit()).toHaveTextContent("追加先を選んでください")
    expect(submit()).toBeDisabled()
  })

  it("グループの一覧を読み終えるまでは追加できず、読み終えたらそのグループのリストを選ぶ", async () => {
    login()
    state.selectedGroupId = G.id
    state.isGroupsLoading = true
    await addList(userDb, "個人")
    const ours = await addList(userDb, "家族の買い物", { groupId: G.id })
    // 商品の名前を読み始めたら、リストの一覧は読み終えて画面に届いている
    const readNames = vi.spyOn(userDb.listItems, "where")
    const view = render(<PastePage />)
    paste("牛乳")
    await waitFor(() => expect(readNames).toHaveBeenCalled())
    expect(screen.getByText("追加先を読み込み中...")).toBeInTheDocument()
    expect(submit()).toBeDisabled()
    state.groups = [G]
    state.isGroupsLoading = false
    view.rerender(<PastePage />)
    expect((await target(ours.id)).checked).toBe(true)
  })

  it("最初の同期で届いたリストを、同期の前の空の一覧で「新しいリスト」に決めずに選ぶ", async () => {
    login()
    state.lastSyncAt = null
    const view = render(<PastePage />)
    paste("牛乳")
    // 同期の前の空の一覧を読み終えさせる
    await act(async () => new Promise((resolve) => void userDb.lists.toArray().then(() => setImmediate(resolve))))
    // 届いたリストの知らせが画面に着く前に、最初の同期が終わる
    const list: ShoppingList = { id: crypto.randomUUID(), name: "週末", status: "in_progress", createdAt: new Date(++lastTime) }
    const saved = userDb.lists.add(list)
    state.lastSyncAt = new Date()
    view.rerender(<PastePage />)
    await act(async () => void (await saved))
    expect((await target(list.id)).checked).toBe(true)
  })
})

describe("追加する", () => {
  it("選んだ行だけを入れて、リストの詳細に置き換えて移る。続けて押しても 1 回だけ", async () => {
    render(<PastePage />)
    paste("牛乳\n卵\nパン")
    await target("new")
    fireEvent.click(row("卵"))
    fireEvent.click(submit())
    fireEvent.click(submit())
    await waitFor(() => expect(state.replace).toHaveBeenCalledTimes(1))
    const [list] = await guestDb.lists.toArray()
    expect(list.name).toBe("買い物リスト")
    expect(state.replace).toHaveBeenCalledWith(`/lists/detail?id=${list.id}`)
    expect((await guestDb.listItems.toArray()).map((i) => i.name).sort()).toEqual(["パン", "牛乳"])
    expect(await guestDb.items.count()).toBe(2)
    expect(await guestDb.syncQueue.count()).toBe(0)
    // 書き終わって、画面が移るまでの間
    expect(submit()).toBeDisabled()
    fireEvent.click(submit())
    expect(await guestDb.lists.count()).toBe(1)
  })

  it("失敗したら何も書かず、行と選択を残し、記録に商品の名前を出さない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const fail = () => {
      throw new Error("書けない 卵")
    }
    guestDb.listItems.hook("creating", fail)
    render(<PastePage />)
    paste("牛乳\n卵\nパン")
    await target("new")
    fireEvent.click(row("パン"))
    fireEvent.click(submit())
    await waitFor(() => expect(state.showError).toHaveBeenCalledWith("リストに追加できませんでした"))
    guestDb.listItems.hook("creating").unsubscribe(fail)
    expect(await guestDb.lists.count()).toBe(0)
    expect([row("牛乳").checked, row("卵").checked, row("パン").checked]).toEqual([true, true, false])
    expect(submit()).toBeEnabled()
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/牛乳|卵/)
  })

  it("リストの名前が決まりに合わなければ、欄に理由を出して書かない", async () => {
    render(<PastePage />)
    paste("牛乳")
    await target("new")
    fireEvent.change(screen.getByTestId("paste-list-name"), { target: { value: "e1.AAAA" } })
    fireEvent.click(submit())
    expect(await screen.findByText("この形のリスト名は使えません")).toBeInTheDocument()
    expect(await guestDb.lists.count()).toBe(0)
  })

  it("一覧に届く前に完了したリストには入れず、選び直すよう出す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const list = await addList(guestDb, "週末")
    render(<PastePage />)
    paste("牛乳")
    await target(list.id)
    await waitFor(() => expect(submit()).toBeEnabled())
    // 完了の書き込みを先に並べ、画面に届く前に押す
    const completed = guestDb.lists.update(list.id, { status: "completed" })
    fireEvent.click(submit())
    await completed
    await waitFor(() =>
      expect(state.showToast).toHaveBeenCalledWith({
        message: "このリストには追加できません。追加先を選び直してください",
        tone: "error",
      })
    )
    expect(await guestDb.items.count()).toBe(0)
    expect(rowNames()).toEqual(["牛乳"])
  })
})

describe("ログインと鍵の状態", () => {
  const lockable = async () => {
    const key = await newValueKey()
    state.sealingKey = vi.fn(() => {
      if (!keyVault.getSnapshot().open) throw new KeyClosedError()
      return key
    })
    return () =>
      act(() =>
        keyVault.setOpen(
          { userId: USER.id, generation: 1, method: "prf", dataKey: key.key, lastUsedAt: Date.now() },
          keyVault.epoch(USER.id)
        )
      )
  }

  it("リストが 0 件でも、鍵を開くまで追加できない。共有の行は残り、開けば暗号化して入る", async () => {
    login()
    const open = await lockable()
    openShared(clipPastedText("牛乳"))
    render(<PastePage />)
    await waitFor(() => expect(state.sealingKey).toHaveBeenCalled())
    expect(await screen.findByText("追加先を読み込み中...")).toBeInTheDocument()
    expect(submit()).toBeDisabled()
    open()
    await target("new")
    expect(rowNames()).toEqual(["牛乳"])
    fireEvent.click(submit())
    await waitFor(() => expect(state.replace).toHaveBeenCalled())
    expect((await userDb.items.toArray())[0].name).toMatch(/^e1\./)
    expect(await guestDb.items.count()).toBe(0)
  })

  it.each([
    ["取り込みが終わるまで", () => void (state.isMergeCompleted = false)],
    ["最初の同期が終わるまで", () => void (state.lastSyncAt = null)],
  ])("%sは追加できず、ゲストの DB にも書かない", async (_, before) => {
    login()
    before()
    const view = render(<PastePage />)
    paste("牛乳")
    expect(screen.getByText("追加先を読み込み中...")).toBeInTheDocument()
    fireEvent.click(submit())
    expect(submit()).toBeDisabled()
    login()
    view.rerender(<PastePage />)
    await target("new")
    await waitFor(() => expect(submit()).toBeEnabled())
    expect([await guestDb.items.count(), await userDb.items.count()]).toEqual([0, 0])
    expect(rowNames()).toEqual(["牛乳"])
  })

  it("グループの鍵を待っている間は、エラーの画面にせず、理由を出して追加させない", async () => {
    login()
    state.groups = [G]
    state.selectedGroupId = G.id
    state.groupKeys = { isReady: () => true, isPlain: () => false, currentKey: () => null, keyOf: () => null, goneKey: () => null }
    render(<PastePage />)
    paste("牛乳")
    expect(await screen.findByText("このグループの鍵がまだ届いていないので、追加できません")).toBeInTheDocument()
    expect(submit()).toBeDisabled()
  })
})
