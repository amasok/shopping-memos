import "fake-indexeddb/auto"
import { type ReactNode } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createClock } from "@/infrastructure/local/clock"
import { ShoppingMemosDB, db as guestDb, type ShoppingList } from "@/lib/db"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { clipPastedText, type ClippedText } from "@/shared/schemas/pasteLimits"
import { newValueKey } from "@/test/valueKey"

/** まとめて追加の画面の、途中で状態が替わる場合（#493）。端末の DB は本物（fake-indexeddb）を使う */
const state = vi.hoisted(() => ({
  user: null as null | { id: string },
  isMergeCompleted: false,
  selectedGroupId: undefined as string | undefined,
  groups: [] as { id: string; name: string }[],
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
  useGroups: () => ({ groups: state.groups, isLoading: false, isUnknown: false }),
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
    user: null, isMergeCompleted: false, selectedGroupId: undefined, groups: [], engine: null,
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

async function openKey() {
  const key = await newValueKey()
  state.sealingKey = () => {
    if (!keyVault.getSnapshot().open) throw new KeyClosedError()
    return key
  }
  const open = () =>
    act(() =>
      keyVault.setOpen(
        { userId: USER.id, generation: 1, method: "prf", dataKey: key.key, lastUsedAt: Date.now() },
        keyVault.epoch(USER.id)
      )
    )
  open()
  return open
}

describe("並べた後に状態が替わる", () => {
  it("鍵が閉じたら追加できず、開き直せば行と選択と追加先が残っている", async () => {
    login()
    const open = await openKey()
    const list = await addList(userDb, "週末")
    render(<PastePage />)
    paste("牛乳\n卵")
    expect((await target(list.id)).checked).toBe(true)
    await waitFor(() => expect(submit()).toBeEnabled())
    fireEvent.click(row("卵"))

    act(() => keyVault.clear())
    await waitFor(() => expect(submit()).toBeDisabled())
    fireEvent.click(submit())
    expect(await userDb.listItems.count()).toBe(0)

    open()
    await waitFor(() => expect(submit()).toBeEnabled())
    expect((await target(list.id)).checked).toBe(true)
    expect([row("牛乳").checked, row("卵").checked]).toEqual([true, false])
  })

  it("「新しいリスト」を選んだ後に鍵が閉じても、追加できない", async () => {
    login()
    await openKey()
    render(<PastePage />)
    paste("牛乳")
    expect((await target("new")).checked).toBe(true)
    await waitFor(() => expect(submit()).toBeEnabled())

    act(() => keyVault.clear())
    await waitFor(() => expect(submit()).toBeDisabled())
    fireEvent.click(submit())
    expect([await userDb.lists.count(), await userDb.items.count()]).toEqual([0, 0])
    expect(state.showError).not.toHaveBeenCalled()
  })

  it("取り込みがやり直しになったら追加できず、ゲストの DB に書かない", async () => {
    login()
    const view = render(<PastePage />)
    paste("牛乳")
    await target("new")
    await waitFor(() => expect(submit()).toBeEnabled())
    state.isMergeCompleted = false
    view.rerender(<PastePage />)
    expect(submit()).toBeDisabled()
    fireEvent.click(submit())
    expect([await guestDb.items.count(), await userDb.items.count()]).toEqual([0, 0])
    expect(rowNames()).toEqual(["牛乳"])
  })

  it("グループを変えた直後は、前のグループの追加先では書けない", async () => {
    login()
    state.groups = [G]
    const mine = await addList(userDb, "個人")
    const view = render(<PastePage />)
    paste("牛乳")
    expect((await target(mine.id)).checked).toBe(true)
    await waitFor(() => expect(submit()).toBeEnabled())
    state.selectedGroupId = G.id
    view.rerender(<PastePage />)
    expect(submit()).toBeDisabled()
    fireEvent.click(submit())
    await target("new")
    expect(screen.queryByTestId(`paste-target-${mine.id}`)).toBeNull()
    expect(await userDb.listItems.count()).toBe(0)
  })

  it("進行中のリストが増えても、「新しいリスト」の選択を変えない", async () => {
    render(<PastePage />)
    paste("牛乳")
    expect((await target("new")).checked).toBe(true)
    const added = await act(() => addList(guestDb, "ほかのタブのリスト"))
    expect((await target(added.id)).checked).toBe(false)
    expect((await target("new")).checked).toBe(true)
  })

  it("既にあるリストへも、続けて押して 1 回だけ入る", async () => {
    const list = await addList(guestDb, "週末")
    render(<PastePage />)
    paste("牛乳")
    await target(list.id)
    await waitFor(() => expect(submit()).toBeEnabled())
    act(() => {
      submit().click()
      submit().click()
    })
    await waitFor(() => expect(state.replace).toHaveBeenCalledTimes(1))
    expect(await guestDb.listItems.count()).toBe(1)
  })
})

describe("文を残さない", () => {
  it("並べて追加しても、文は localStorage・sessionStorage・URL・履歴の状態・コンソールに出ない", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level))
    openShared(clipPastedText("ひみつの牛乳"))
    render(<PastePage />)
    await target("new")
    fireEvent.click(submit())
    await waitFor(() => expect(state.replace).toHaveBeenCalled())
    const kept = JSON.stringify([
      { ...localStorage }, { ...sessionStorage }, window.location.href, window.history.state,
      state.replace.mock.calls, logs.flatMap((log) => log.mock.calls),
    ])
    expect(kept).not.toMatch(/ひみつ|%E3%81%B2/)
  })

  it.each(["from=shared", "from=", "text=%E7%89%9B%E4%B9%B3"])("?%s では尋ねず、URL の文を欄に入れない", (query) => {
    state.query = query
    render(<PastePage />)
    expect(textarea().value).toBe("")
    expect(state.takeSharedText).not.toHaveBeenCalled()
  })
})
