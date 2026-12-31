import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { renderWithQuery } from "@/components/features/groups/__tests__/inviteTestkit"
import { encryptValue, generateGroupKey, importGroupValueKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { deletedNamesCell } from "@/modules/e2ee/domain/encryptedColumns"
import type { AgentActivity } from "@/modules/notifications/domain/agentActivity"

/** ホーム・ベル・一覧（#376）。状態は本物の NotificationsProvider が持ち、サーバーだけを差し替える */
interface Row {
  id: string
  kind: string
  groupId: string | null
  itemCount: number | null
  createdAt: Date
  readAt: Date | null
  isDone: boolean
  /** 前の版のサーバーの応答には、ない */
  activities?: AgentActivity[] | null
}
const h = vi.hoisted(() => ({
  auth: {} as { user: { id: string } | null; status: string; isLoading: boolean; login: () => Promise<void>; refresh: () => void },
  sync: { sessionExpired: false } as { sessionExpired: boolean; groupKeys?: unknown },
  getGroupMembers: vi.fn(),
  isOffline: false,
  deletion: null as null | {
    status: { executeAfter: Date } | null | undefined
    isBannerShown: boolean
    isLoading: boolean
  },
  rows: [] as Row[],
  list: vi.fn(),
  markRead: vi.fn(),
  showError: vi.fn(),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => h.auth }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => h.sync }))
vi.mock("@/contexts/AccountDeletionContext", () => ({ useAccountDeletion: () => h.deletion }))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: h.showError }) }))
vi.mock("@/hooks/useConnectivity", () => ({ useConnectivity: () => ({ isOffline: h.isOffline }) }))
vi.mock("@/hooks/data", () => ({ useGroups: () => ({ groups: GROUPS }) }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: ({ title }: { title: string }) => <h1>{title}</h1> }))
// jsdom は画面を移れないので、押したことだけを確かめる
vi.mock("next/link", () => ({
  default: ({ onClick, ...props }: React.ComponentProps<"a">) => (
    <a
      {...props}
      onClick={(event) => {
        event.preventDefault()
        onClick?.(event)
      }}
    />
  ),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const client = {
    notifications: {
      list: { query: () => h.list() },
      markRead: { mutate: (input: unknown) => h.markRead(input) },
    },
    identity: { getGroupMembers: { query: (input: { groupId: string }) => h.getGroupMembers(input) } },
  }
  return { trpc: { useUtils: () => ({ client }) } }
})

import NotificationsPage from "@/app/notifications/page"
import { NotificationsProvider } from "@/contexts/NotificationsContext"
import { HomeNotices } from "../HomeNotices"
import { NotificationBell } from "../NotificationBell"

const GROUPS = [{ id: "g1", name: "見本の家族" }]
/** 退会の申し込みがあるとき */
const PENDING = { executeAfter: new Date(Date.UTC(2026, 11, 31)) }
const at = (minute: number) => new Date(Date.UTC(2026, 11, 24, 0, minute))
const row = (id: string, overrides: Partial<Row> = {}): Row => ({
  id,
  kind: "join_approved",
  groupId: "g1",
  itemCount: null,
  createdAt: at(1),
  readAt: null,
  isDone: false,
  ...overrides,
})

const Home = () => (
  <>
    <NotificationBell />
    <HomeNotices groups={GROUPS} />
  </>
)
const inApp = (children: ReactNode) => <NotificationsProvider>{children}</NotificationsProvider>
const bell = () => screen.getByTestId("notification-bell")
const rowsIn = (testId: string) => within(screen.getByTestId(testId)).getAllByRole("listitem")

beforeEach(() => {
  h.auth = { user: { id: "u1" }, status: "authenticated", isLoading: false, login: vi.fn(async () => {}), refresh: vi.fn() }
  h.sync = { sessionExpired: false }
  h.getGroupMembers.mockReset().mockResolvedValue([])
  h.isOffline = false
  h.deletion = { status: null, isBannerShown: false, isLoading: false }
  h.rows = []
  h.list.mockReset().mockImplementation(async () => ({
    notices: h.rows.map((each) => ({ ...each })),
    unreadCount: h.rows.filter(({ readAt, isDone }) => !readAt && !isDone).length,
  }))
  h.markRead.mockReset().mockImplementation(async (input: { notices: { id: string; createdAt: Date }[] }) => {
    for (const { id, createdAt } of input.notices) {
      const found = h.rows.find((each) => each.id === id && each.createdAt.getTime() === createdAt.getTime())
      if (found) found.readAt = new Date()
    }
  })
  h.showError.mockReset()
})
afterEach(cleanup)

describe("ホーム", () => {
  // Scenario: ホームに出て閉じると消える
  it("まだ見ていないお知らせを出し、閉じると消えて、サーバーでも見たことになる", async () => {
    h.rows = [row("n1")]
    renderWithQuery(inApp(<Home />))
    const item = await screen.findByTestId("notice-join_approved")
    expect(item).toHaveTextContent("「見本の家族」への参加が承認されました")
    expect(item).toHaveTextContent("12月24日 9:01")
    fireEvent.click(within(item).getByRole("button", { name: "閉じる" }))
    expect(screen.queryByTestId("home-notices")).toBeNull()
    expect(bell()).toHaveAccessibleName("お知らせ")
    await waitFor(() => expect(h.rows[0].readAt).not.toBeNull())
    expect(h.showError).not.toHaveBeenCalled()
  })

  it("閉じるのに失敗したら、元に戻して知らせる", async () => {
    h.rows = [row("n1")]
    h.markRead.mockRejectedValue(new Error("Failed to fetch"))
    renderWithQuery(inApp(<Home />))
    fireEvent.click(await screen.findByRole("button", { name: "閉じる" }))
    await waitFor(() => expect(h.showError).toHaveBeenCalledWith("お知らせを閉じられませんでした"))
    expect(screen.getByTestId("notice-join_approved")).toBeInTheDocument()
  })

  it("文を押すと開く先へ移り、見たことになる", async () => {
    h.rows = [row("n1")]
    renderWithQuery(inApp(<Home />))
    const link = await screen.findByRole("link", { name: /参加が承認されました/ })
    expect(link).toHaveAttribute("href", "/groups/g1")
    fireEvent.click(link)
    expect(screen.queryByTestId("home-notices")).toBeNull()
    await waitFor(() => expect(h.rows[0].readAt).not.toBeNull())
  })

  it("開くもののないお知らせは、押せるようにせず、閉じるだけを置く", async () => {
    h.rows = [row("n1", { kind: "join_declined", groupId: null })]
    renderWithQuery(inApp(<Home />))
    const item = await screen.findByTestId("notice-join_declined")
    expect(within(item).queryByRole("link")).toBeNull()
    expect(within(item).getByRole("button", { name: "閉じる" })).toHaveClass("h-11", "w-11")
  })

  // Scenario: 4 件目からは一覧に回す
  it("5 件あれば、新しい 3 件と「ほか 2 件を見る」を出し、ベルの名前は「お知らせ 5 件」になる", async () => {
    h.rows = [5, 4, 3, 2, 1].map((minute) => row(`n${minute}`, { createdAt: at(minute) }))
    renderWithQuery(inApp(<Home />))
    await screen.findByTestId("home-notices")
    expect(rowsIn("home-notices").map((each) => each.querySelector("time")?.textContent)).toEqual([
      "12月24日 9:05",
      "12月24日 9:04",
      "12月24日 9:03",
    ])
    expect(screen.getByRole("link", { name: "ほか 2 件を見る" })).toHaveAttribute("href", "/notifications")
    expect(bell()).toHaveAccessibleName("お知らせ 5 件")
  })

  // Scenario: 参加の申し込みがホームに残る
  it("エージェントの追加・変更・リスト作成は、件数付きで、先に来た参加の申し込みの後ろに新しい順に並ぶ", async () => {
    const byAgent = (id: string, kind: string, minute: number) =>
      row(id, { kind, groupId: null, itemCount: minute, createdAt: at(minute) })
    h.rows = [
      byAgent("n4", "mcp_list_created", 4),
      byAgent("n3", "mcp_items_updated", 3),
      byAgent("n2", "mcp_items_added", 2),
      row("n1", { kind: "join_requested", createdAt: at(1) }),
    ]
    renderWithQuery(inApp(<Home />))
    await screen.findByTestId("home-notices")
    const [first, second, third, ...rest] = rowsIn("home-notices")
    expect(first).toHaveTextContent("「見本の家族」に、参加の申し込みが届いています")
    expect(second).toHaveTextContent("外部のエージェントが買い物リストを 4 件作りました")
    expect(third).toHaveTextContent("外部のエージェントが商品を 3 回変更しました")
    expect(rest).toEqual([])
    expect(screen.getByTestId("home-notices-more")).toHaveTextContent("ほか 1 件を見る")
  })

  it("エージェントの削除は後ろに回さず、件数がなければ数のない文を出す", async () => {
    h.rows = [
      row("n3", { kind: "mcp_items_added", groupId: null, itemCount: 1, createdAt: at(3) }),
      row("n2", { kind: "mcp_items_deleted", groupId: null, createdAt: at(2) }),
      row("n1", { createdAt: at(1) }),
    ]
    renderWithQuery(inApp(<Home />))
    await screen.findByTestId("home-notices")
    expect(rowsIn("home-notices").map((each) => each.dataset.testid)).toEqual([
      "notice-mcp_items_deleted",
      "notice-join_approved",
      "notice-mcp_items_added",
    ])
    expect(screen.getByTestId("notice-mcp_items_deleted")).toHaveTextContent("外部のエージェントが商品を消しました")
  })

  it("3 件までなら「ほか」を出さない", async () => {
    h.rows = [3, 2, 1].map((minute) => row(`n${minute}`, { createdAt: at(minute) }))
    renderWithQuery(inApp(<Home />))
    await screen.findByTestId("home-notices")
    expect(screen.queryByTestId("home-notices-more")).toBeNull()
  })

  it("見たものと、対応が済んだものは出さない", async () => {
    h.rows = [row("n1", { readAt: at(2) }), row("n2", { kind: "join_requested", isDone: true })]
    renderWithQuery(inApp(<Home />))
    await waitFor(() => expect(h.list).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByTestId("home-notices")).toBeNull()
    expect(bell()).toHaveAccessibleName("お知らせ")
  })

  // Scenario: 退会の申し込みは上の知らせと二重に出ない
  it("上の赤い知らせが出ている間は、退会の申し込みを出さず、「ほか」にも数えない", async () => {
    h.deletion = { status: PENDING, isBannerShown: true, isLoading: false }
    h.rows = [row("n0", { kind: "deletion_requested", groupId: null }), ...[3, 2, 1].map((n) => row(`n${n}`))]
    renderWithQuery(inApp(<Home />))
    await screen.findByTestId("home-notices")
    expect(rowsIn("home-notices")).toHaveLength(3)
    expect(screen.queryByTestId("notice-deletion_requested")).toBeNull()
    expect(screen.queryByTestId("home-notices-more")).toBeNull()
    expect(bell()).toHaveAccessibleName("お知らせ 4 件")
  })

  it.each([
    ["読み終える前", { status: undefined, isBannerShown: false, isLoading: true }, false],
    ["申し込みがないと読めた", { status: null, isBannerShown: false, isLoading: false }, false],
    ["申し込みがあり、赤い知らせが出ている", { status: PENDING, isBannerShown: true, isLoading: false }, false],
    ["申し込みがあるが、赤い知らせは隠れている", { status: PENDING, isBannerShown: false, isLoading: false }, true],
    ["読めなくて分からない", { status: undefined, isBannerShown: false, isLoading: false }, true],
  ])("退会の状態が「%s」のとき、ホームに退会の申し込みを出すか", async (_, deletion, isShown) => {
    h.deletion = deletion
    h.rows = [row("n0", { kind: "deletion_requested", groupId: null })]
    renderWithQuery(inApp(<Home />))
    await waitFor(() => expect(bell()).toHaveAccessibleName("お知らせ 1 件"))
    expect(screen.queryAllByTestId("notice-deletion_requested")).toHaveLength(isShown ? 1 : 0)
  })

  it("赤い知らせから取り消した後も、オフラインになっても、退会の申し込みをホームに出さない", async () => {
    h.deletion = { status: PENDING, isBannerShown: true, isLoading: false }
    h.rows = [row("n0", { kind: "deletion_requested", groupId: null })]
    const view = renderWithQuery(inApp(<Home />))
    await waitFor(() => expect(bell()).toHaveAccessibleName("お知らせ 1 件"))
    h.deletion = { status: null, isBannerShown: false, isLoading: false }
    view.rerender(inApp(<Home />))
    expect(screen.queryByTestId("home-notices")).toBeNull()
    h.isOffline = true
    view.rerender(inApp(<Home />))
    expect(screen.queryByTestId("home-notices")).toBeNull()
    expect(bell()).toHaveAccessibleName("お知らせ 1 件")
  })

  it("取り消し済みの申し込みは「ほか」に数えず、ベルの件数は、ホームの分と「ほか」にその 1 件を足した数になる", async () => {
    h.deletion = { status: null, isBannerShown: false, isLoading: false }
    h.rows = [
      row("n0", { kind: "deletion_requested", groupId: null, createdAt: at(6) }),
      ...[5, 4, 3, 2, 1].map((minute) => row(`n${minute}`, { createdAt: at(minute) })),
    ]
    renderWithQuery(inApp(<Home />))
    await screen.findByTestId("home-notices")
    expect(rowsIn("home-notices")).toHaveLength(3)
    expect(screen.queryByTestId("notice-deletion_requested")).toBeNull()
    expect(screen.getByTestId("home-notices-more")).toHaveTextContent("ほか 2 件を見る")
    expect(bell()).toHaveAccessibleName("お知らせ 6 件")
  })

  // Scenario: 名前を引けないグループは名前のない文になる
  it("端末にないグループは、ID も空の「」も出さず、名前のない文にする", async () => {
    h.rows = [row("n1", { kind: "group_removed", groupId: "gone-group" })]
    renderWithQuery(inApp(<Home />))
    const item = await screen.findByTestId("notice-group_removed")
    expect(item).toHaveTextContent("グループから外されました")
    expect(item.textContent).not.toMatch(/「|gone-group/)
  })

  // Scenario: ゲストには出ない
  it("ゲストには、ベルもお知らせも出さず、API を呼ばない", async () => {
    h.auth = { ...h.auth, user: null, status: "unauthenticated" }
    h.rows = [row("n1")]
    renderWithQuery(inApp(<Home />))
    await act(async () => {})
    expect(screen.queryByTestId("notification-bell")).toBeNull()
    expect(screen.queryByTestId("home-notices")).toBeNull()
    expect(h.list).not.toHaveBeenCalled()
  })
})

describe("グループの商品への、エージェントの操作（#428）", () => {
  let key: GroupKey
  beforeEach(async () => {
    key = generateGroupKey("g1", 1)
    await holdKey(true)
    h.getGroupMembers.mockResolvedValue([member("u1", "太郎"), member("u2", "花子")])
  })
  const member = (userId: string, name: string | null) => ({ userId, user: { id: userId, name } })
  /** 端末がグループの鍵を持つか。view は、鍵が変わるたびに別のものになる */
  async function holdKey(isHeld: boolean, isMember = true) {
    const valueKey = isHeld ? await importGroupValueKey(key) : null
    h.sync = {
      sessionExpired: false,
      groupKeys: {
        isMember: (groupId: string) => isMember && groupId === "g1",
        keyOf: (_groupId: string, keyId: string) => (keyId === key.keyId ? valueKey : null),
      },
    }
  }
  async function deleted(...names: string[]) {
    const id = crypto.randomUUID()
    const value = await encryptValue(await importGroupValueKey(key), deletedNamesCell(id), JSON.stringify(names))
    return { id, value, count: names.length }
  }
  const byUser = (userId: string, itemCount: number, ...each: AgentActivity["deleted"]) => ({ userId, itemCount, deleted: each })
  const work = (kind: string, activities: AgentActivity[] | null | undefined, over: Partial<Row> = {}) =>
    row(`n-${kind}`, {
      kind: `group_agent_items_${kind}`,
      itemCount: activities?.reduce((sum, { itemCount }) => sum + itemCount, 0) ?? 3,
      activities,
      ...over,
    })
  const shown = async (kind: string) => screen.findByTestId(`notice-group_agent_items_${kind}`)
  const breakdown = (item: HTMLElement) => within(item).queryAllByTestId("notice-breakdown").map((line) => line.textContent)

  // Scenario: だれが何を消したかが分かる
  it.each([
    ["ホーム", () => <Home />],
    ["一覧", () => <NotificationsPage />],
  ])("%s: だれが何を消したかを、メンバーの名前と、端末で開いた商品の名前で出す", async (_, screenOf) => {
    h.rows = [
      work("deleted", [byUser("u2", 3, await deleted("牛乳"), await deleted("卵")), byUser("u1", 1, await deleted("豆乳"))]),
    ]
    renderWithQuery(inApp(screenOf()))
    const item = await shown("deleted")
    await waitFor(() =>
      expect(breakdown(item)).toEqual(["花子さんのエージェントが 3 件（牛乳、卵 ほか 1 件）", "あなたのエージェントが 1 件（豆乳）"])
    )
    expect(item).toHaveTextContent("「見本の家族」の商品を、外部のエージェントが 4 件消しました")
    expect(h.getGroupMembers).toHaveBeenCalledExactlyOnceWith({ groupId: "g1" })
  })

  it("人・グループ・商品の名前を 1 つずつ <bdi> で囲み、間の文は囲まない", async () => {
    const [person, item1] = ["花\u202e子", "牛\u202e乳"]
    h.getGroupMembers.mockResolvedValue([member("u1", "太郎"), member("u2", person)])
    h.rows = [
      work("deleted", [byUser("u2", 2, await deleted(item1, "卵")), byUser("u1", 1)]),
      work("added", [byUser("u2", 1)]),
    ]
    renderWithQuery(inApp(<Home />))
    const isolated = (element: HTMLElement) => [...element.querySelectorAll("bdi")].map((each) => each.textContent)
    const item = await shown("deleted")
    await waitFor(() => expect(isolated(item)).toEqual(["見本の家族", person, item1, "卵"]))
    expect(isolated(await shown("added"))).toEqual(["見本の家族", person])
  })

  it("長い内訳は、ホームでは 2 行で切り、一覧では切らない。どちらも全部の名前を持つ", async () => {
    const names = Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(100, "あ"))
    h.rows = [work("deleted", [byUser("u2", 50, await deleted(...names))])]
    for (const [screenOf, isCut] of [
      [() => <Home />, true],
      [() => <NotificationsPage />, false],
    ] as const) {
      renderWithQuery(inApp(screenOf()))
      const item = await shown("deleted")
      await waitFor(() => expect(breakdown(item)).toEqual([names.join("、")]))
      expect(item.querySelectorAll(".line-clamp-2")).toHaveLength(isCut ? 1 : 0)
      cleanup()
    }
  })

  it("操作した人が多くても、ホームでは内訳の全体を 1 つにまとめて 2 行で切り、一覧では人ごとに全部出す", async () => {
    const userIds = Array.from({ length: 10 }, (_, i) => `u${i + 1}`)
    h.getGroupMembers.mockResolvedValue(userIds.map((id) => member(id, `${id}番`)))
    h.rows = [work("deleted", userIds.map((id) => byUser(id, 1)))]
    for (const [screenOf, isCut] of [
      [() => <Home />, true],
      [() => <NotificationsPage />, false],
    ] as const) {
      renderWithQuery(inApp(screenOf()))
      const item = await shown("deleted")
      await waitFor(() => expect(breakdown(item)).toHaveLength(10))
      const cut = [...item.querySelectorAll(".line-clamp-2")]
      expect(cut.map((element) => within(element as HTMLElement).getAllByTestId("notice-breakdown").length)).toEqual(
        isCut ? [10] : []
      )
      // 文・止め方の案内・日時は、切る範囲に入れない
      expect(cut.every((element) => !/件消しました|止めたいときは|12月/.test(element.textContent ?? ""))).toBe(true)
      expect(item).toHaveTextContent("止めたいときは")
      cleanup()
    }
  })

  it("参加の申し込みなどの文でも、グループの名前だけを <bdi> で囲む", async () => {
    h.rows = [row("n1", { kind: "join_requested" }), row("n2", { kind: "group_agents_enabled" })]
    renderWithQuery(inApp(<Home />))
    for (const kind of ["join_requested", "group_agents_enabled"]) {
      const item = await screen.findByTestId(`notice-${kind}`)
      expect([...item.querySelectorAll("bdi")].map((each) => each.textContent)).toEqual(["見本の家族"])
    }
  })

  it("1 人の分なら、その人を文に入れる。一覧を読めていて、いない人は「前のメンバー」にする", async () => {
    h.rows = [work("added", [byUser("u2", 3)]), work("updated", [byUser("gone", 2)])]
    h.getGroupMembers.mockResolvedValue([member("u1", "太郎"), member("u2", null)])
    renderWithQuery(inApp(<Home />))
    const added = await shown("added")
    await waitFor(() => expect(added).toHaveTextContent("名前のないメンバーのエージェントが 3 件追加しました"))
    expect(await shown("updated")).toHaveTextContent("前のメンバーのエージェントが 2 回変更しました")
  })

  // Scenario: メンバーの一覧を読めなければ人を出さない
  it("メンバーの一覧を読み込み中か、読めなければ、人も「前のメンバー」も出さずに、合計だけを出す", async () => {
    h.rows = [work("deleted", [byUser("u2", 2, await deleted("卵", "牛乳")), byUser("u1", 1)])]
    let fail: (error: Error) => void = () => {}
    h.getGroupMembers.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    renderWithQuery(inApp(<Home />))
    const item = await shown("deleted")
    const total = "外部のエージェントが 3 件消しました"
    await waitFor(() => expect(h.getGroupMembers).toHaveBeenCalled())
    expect(item).toHaveTextContent(total)
    expect(breakdown(item)).toEqual([])
    await act(async () => fail(new Error("FORBIDDEN")))
    expect(item).toHaveTextContent(total)
    expect(item.textContent).not.toMatch(/前のメンバー|花子|卵|e1\./)
  })

  it("1 つのグループの一覧を読めなくても、ほかのグループの人は出す", async () => {
    h.rows = [work("added", [byUser("u2", 3)]), work("updated", [byUser("u2", 2)], { groupId: "g2" })]
    h.getGroupMembers.mockImplementation(async ({ groupId }) => {
      if (groupId === "g2") throw new Error("FORBIDDEN")
      return [member("u2", "花子")]
    })
    renderWithQuery(inApp(<Home />))
    const added = await shown("added")
    await waitFor(() => expect(added).toHaveTextContent("花子さんのエージェントが 3 件追加しました"))
    expect(await shown("updated")).toHaveTextContent("グループの商品を、外部のエージェントが 2 回変更しました")
  })

  it("お知らせを読み直す間、前の一覧にいない人を「前のメンバー」と決めず、読めたら名前を出す", async () => {
    h.rows = [work("added", [byUser("u2", 1)])]
    const view = renderWithQuery(inApp(<Home />))
    const item = await shown("added")
    await waitFor(() => expect(item).toHaveTextContent("花子さんのエージェントが 1 件"))

    let answer: (members: unknown) => void = () => {}
    h.getGroupMembers.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    h.rows = [work("added", [byUser("u3", 1)], { createdAt: at(9) })]
    await act(async () => void view.client.refetchQueries({ predicate: ({ queryKey }) => queryKey.length === 2 }))
    await waitFor(() => expect(h.getGroupMembers).toHaveBeenCalledTimes(2))
    const next = await shown("added")
    expect(next).toHaveTextContent("外部のエージェントが 1 件追加しました")
    await act(async () => answer([member("u1", "太郎"), member("u3", "次郎")]))
    await waitFor(() => expect(next).toHaveTextContent("次郎さんのエージェントが 1 件追加しました"))
  })

  // Scenario: 鍵を開けない人には件数だけが出る
  it.each([
    ["鍵を持たない", () => holdKey(false)],
    ["もうメンバーでない", () => holdKey(true, false)],
    ["鍵束がまだない", async () => void (h.sync = { sessionExpired: false, groupKeys: null })],
  ])("%s 端末では、消した商品の名前を省き、件数だけを出す", async (_, arrange) => {
    await arrange()
    h.rows = [work("deleted", [byUser("u2", 2, await deleted("卵", "牛乳"))])]
    renderWithQuery(inApp(<Home />))
    const item = await shown("deleted")
    await waitFor(() => expect(item).toHaveTextContent("花子さんのエージェントが 2 件消しました"))
    expect(breakdown(item)).toEqual([])
    expect(item.textContent).not.toMatch(/卵|e1\.|読めない/)
  })

  it("開けていた名前も、鍵を失うと出なくなる", async () => {
    h.rows = [work("deleted", [byUser("u2", 1, await deleted("卵"))])]
    const view = renderWithQuery(inApp(<Home />))
    const item = await shown("deleted")
    await waitFor(() => expect(breakdown(item)).toEqual(["卵"]))
    await holdKey(false)
    view.rerender(inApp(<Home />))
    expect(breakdown(item)).toEqual([])
  })

  it("値が別の場所のものにすり替わっているか、中身が名前の配列でなければ、その分だけ省く", async () => {
    const moved = { ...(await deleted("すり替え")), id: crypto.randomUUID() }
    const id = crypto.randomUUID()
    const wrongShape = await encryptValue(await importGroupValueKey(key), deletedNamesCell(id), JSON.stringify({ a: 1 }))
    h.rows = [
      work("deleted", [
        byUser("u2", 4, moved, { id, value: wrongShape, count: 1 }, { id, value: "平文の名前", count: 1 }, await deleted("卵")),
      ]),
    ]
    renderWithQuery(inApp(<Home />))
    const item = await shown("deleted")
    await waitFor(() => expect(breakdown(item)).toEqual(["卵 ほか 3 件"]))
  })

  it.each([undefined, null])("内訳のない応答（前の版のサーバーなど: %s）でも、合計を出し、メンバーの一覧を読まない", async (activities) => {
    h.rows = [work("deleted", activities)]
    renderWithQuery(inApp(<Home />))
    expect(await shown("deleted")).toHaveTextContent("「見本の家族」の商品を、外部のエージェントが 3 件消しました")
    expect(h.getGroupMembers).not.toHaveBeenCalled()
  })

  // Scenario: グループの商品の削除も大事なお知らせの後ろに並ぶ
  it("削除も、先に来た参加の申し込みと本人の安全のお知らせの後ろに並ぶ", async () => {
    h.rows = [
      work("deleted", [byUser("u2", 1)], { createdAt: at(9) }),
      row("n2", { kind: "passkey_added", groupId: null, createdAt: at(2) }),
      row("n1", { kind: "join_requested", createdAt: at(1) }),
    ]
    renderWithQuery(inApp(<Home />))
    await screen.findByTestId("home-notices")
    expect(rowsIn("home-notices").map((each) => each.dataset.testid)).toEqual([
      "notice-passkey_added",
      "notice-join_requested",
      "notice-group_agent_items_deleted",
    ])
  })
})

describe("ベル", () => {
  it.each([
    [9, "9"],
    [10, "9+"],
  ])("%i 件なら印は %s で、名前には本当の件数が入る", async (count, badge) => {
    h.rows = Array.from({ length: count }, (_, i) => row(`n${i}`))
    renderWithQuery(inApp(<Home />))
    expect(await screen.findByTestId("notification-badge")).toHaveTextContent(badge)
    expect(bell()).toHaveAccessibleName(`お知らせ ${count} 件`)
    expect(bell()).toHaveAttribute("href", "/notifications")
  })

  it("まだ見ていないものがなければ、印を出さない", async () => {
    renderWithQuery(inApp(<Home />))
    await act(async () => {})
    expect(bell()).toHaveAccessibleName("お知らせ")
    expect(screen.queryByTestId("notification-badge")).toBeNull()
  })
})

describe("一覧", () => {
  // Scenario: 一覧を開くと件数が消える
  it("開いたら出した分を見たことにし、離れるまで印を残す。ホームに戻ると件数もお知らせも消えている", async () => {
    h.rows = [row("n1"), row("n2", { kind: "passkey_added", groupId: null, readAt: at(2) })]
    const view = renderWithQuery(inApp(<NotificationsPage />))
    await screen.findByTestId("notice-list")
    await waitFor(() => expect(h.rows[0].readAt).not.toBeNull())
    expect(h.markRead).toHaveBeenCalledTimes(1)
    expect(h.markRead).toHaveBeenCalledWith({ notices: [{ id: "n1", createdAt: at(1) }], expectedUserId: "u1" })
    expect(within(screen.getByTestId("notice-join_approved")).getByText("まだ見ていないお知らせ")).toBeInTheDocument()
    expect(within(screen.getByTestId("notice-passkey_added")).queryByText("まだ見ていないお知らせ")).toBeNull()

    view.rerender(inApp(<Home />))
    expect(bell()).toHaveAccessibleName("お知らせ")
    expect(screen.queryByTestId("home-notices")).toBeNull()

    view.rerender(inApp(<NotificationsPage />))
    expect(rowsIn("notice-list")).toHaveLength(2)
    expect(screen.queryByText("まだ見ていないお知らせ")).toBeNull()
  })

  it("一覧では、エージェントの操作も新しい順に並べ、設定へ移れる", async () => {
    h.rows = [
      row("n2", { kind: "mcp_items_added", groupId: null, itemCount: 12, createdAt: at(2) }),
      row("n1", { kind: "join_requested", createdAt: at(1) }),
    ]
    renderWithQuery(inApp(<NotificationsPage />))
    await screen.findByTestId("notice-list")
    const [first] = rowsIn("notice-list")
    expect(first).toHaveTextContent("外部のエージェントが商品を 12 件追加しました")
    expect(within(first).getByRole("link")).toHaveAttribute("href", "/settings")
  })

  it("見たことにできなくても送り続けず、次に読んだときに送り直す", async () => {
    h.rows = [row("n1")]
    h.markRead.mockRejectedValueOnce(new Error("Failed to fetch"))
    const view = renderWithQuery(inApp(<NotificationsPage />))
    await screen.findByTestId("notice-list")
    await act(async () => {})
    expect(h.markRead).toHaveBeenCalledTimes(1)
    await act(async () => void (await view.client.refetchQueries()))
    await waitFor(() => expect(h.rows[0].readAt).not.toBeNull())
    expect(h.markRead).toHaveBeenCalledTimes(2)
  })

  // Scenario: 退会の申し込みは上の知らせと二重に出ない（一覧には出る）
  it("退会の申し込みは、上の赤い知らせが出ていても一覧には出す", async () => {
    h.deletion = { status: PENDING, isBannerShown: true, isLoading: false }
    h.rows = [row("n1", { kind: "deletion_requested", groupId: null })]
    renderWithQuery(inApp(<NotificationsPage />))
    const item = await screen.findByTestId("notice-deletion_requested")
    expect(item).toHaveTextContent("心当たりがなければ、すぐに取り消し")
    expect(within(item).getByRole("link")).toHaveAttribute("href", "/settings")
  })

  // Scenario: 承認した申し込みは件数から消える・読めなくなるおそれがなくなると済みになる（画面の分）
  it("対応が済んだものは、終わったと出し、押せず、これからの案内も出さない", async () => {
    h.rows = [
      row("n1", { kind: "join_requested", isDone: true }),
      row("n2", { kind: "group_key_loss", isDone: true }),
    ]
    renderWithQuery(inApp(<NotificationsPage />))
    for (const testId of ["notice-join_requested", "notice-group_key_loss"]) {
      const item = await screen.findByTestId(testId)
      expect(item).toHaveTextContent("対応は終わっています")
      expect(within(item).queryByRole("link")).toBeNull()
      expect(within(item).queryByText("まだ見ていないお知らせ")).toBeNull()
      expect(item).not.toHaveTextContent("鍵を渡してもらう")
    }
  })

  it("1 件もなければ、ないことと、消える時期を出す", async () => {
    renderWithQuery(inApp(<NotificationsPage />))
    expect(await screen.findByText("お知らせはありません")).toBeInTheDocument()
    expect(screen.getByText("90 日より前のものは消えます")).toBeInTheDocument()
    expect(h.markRead).not.toHaveBeenCalled()
  })

  // Scenario: オフラインでは読めないと出す
  it("オフラインで開き直したら、読めないと出す", async () => {
    h.auth = { ...h.auth, status: "offline" }
    h.isOffline = true
    renderWithQuery(inApp(<NotificationsPage />))
    expect(await screen.findByText("オフラインでは、お知らせを読めません")).toBeInTheDocument()
    expect(h.list).not.toHaveBeenCalled()
  })

  it("オフラインでも、前に読んだ分があれば出し、見たことは、つながってから送る", async () => {
    h.rows = [row("n1")]
    const view = renderWithQuery(inApp(<Home />))
    await screen.findByTestId("home-notices")
    h.isOffline = true
    view.rerender(inApp(<NotificationsPage />))
    expect(rowsIn("notice-list")).toHaveLength(1)
    expect(h.markRead).not.toHaveBeenCalled()
    h.isOffline = false
    view.rerender(inApp(<NotificationsPage />))
    await waitFor(() => expect(h.markRead).toHaveBeenCalledTimes(1))
  })

  it.each([
    ["ログインしていない", () => (h.auth = { ...h.auth, user: null, status: "unauthenticated" })],
    ["セッションが切れて読めない", () => (h.sync.sessionExpired = true)],
  ])("%s ときは、ログインを案内する", async (_label, arrange) => {
    arrange()
    renderWithQuery(inApp(<NotificationsPage />))
    expect(await screen.findByText("お知らせを見るには、ログインしてください")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "ログイン" }))
    expect(h.auth.login).toHaveBeenCalled()
    expect(h.list).not.toHaveBeenCalled()
  })

  it("読むのに失敗したら、もう一度読み込める", async () => {
    h.rows = [row("n1")]
    h.list.mockRejectedValueOnce(new Error("Failed to fetch"))
    renderWithQuery(inApp(<NotificationsPage />))
    expect(await screen.findByText("お知らせを読めませんでした")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "もう一度読み込む" }))
    expect(await screen.findByTestId("notice-list")).toBeInTheDocument()
  })

  it("開いたまま利用者が替わったら、前の人のお知らせも印も残さない", async () => {
    h.rows = [row("n1")]
    const view = renderWithQuery(inApp(<NotificationsPage />))
    await screen.findByTestId("notice-list")
    h.rows = [row("n1", { kind: "passkey_added", groupId: null, readAt: at(3) })]
    h.auth = { ...h.auth, user: { id: "u2" } }
    view.rerender(inApp(<NotificationsPage />))
    expect(screen.queryByTestId("notice-join_approved")).toBeNull()
    expect(await screen.findByTestId("notice-passkey_added")).toBeInTheDocument()
    expect(screen.queryByText("まだ見ていないお知らせ")).toBeNull()
  })
})
