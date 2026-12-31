import { cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { click, polyfillDialog, server } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { deriveGroupAccessValue, generateGroupKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { renderWithQuery, serverError } from "./inviteTestkit"

/** グループを外部のエージェントに使わせる設定と許可の画面（#428 の 1.5） */
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const MEMBERS = [
  { userId: "a", name: "たろう" },
  { userId: "b", name: "じろう" },
  { userId: "c", name: "さぶろう" },
]

const state = vi.hoisted(() => ({ keyring: null as unknown, sync: vi.fn(async () => {}) }))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
  }
})
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ sync: state.sync, groupKeyring: state.keyring }) }))

import { GroupAgents, GroupAgentsLeaveNotice } from "../GroupAgents"

const { get, enable, allow, disable, setDelete } = server.api.groupAgents
const OFF = {
  serverOn: true, encrypted: true, isOwner: true, state: "off", allowedByMe: false, deleteAllowed: false,
  pendingCount: 0, pendingUserIds: [] as string[] | null,
}
const WAITING = { ...OFF, state: "waiting", allowedByMe: true, pendingCount: 1, pendingUserIds: ["c"] }
const USABLE = { ...OFF, state: "usable", allowedByMe: true }
const asMember = { isOwner: false, pendingUserIds: null }
const viewed = (view: object) => get.mockResolvedValue(view as never)
const show = (userId = "a", props = {}) =>
  renderWithQuery(<GroupAgents groupId={GROUP} userId={userId} members={MEMBERS} {...props} />)
const sheet = () => screen.getByRole("dialog")

let key: GroupKey

beforeAll(polyfillDialog)
beforeEach(() => {
  key = generateGroupKey(GROUP, 1)
  state.keyring = { withCurrentKey: (_: string, work: (k: GroupKey) => unknown) => work(key) }
  state.sync.mockClear()
  for (const mock of [get, enable, allow, disable, setDelete]) mock.mockReset()
  for (const mock of [enable, allow, disable, setDelete]) mock.mockResolvedValue(undefined as never)
})
afterEach(cleanup)

const accessOf = async () => ({ groupId: GROUP, keyId: key.keyId, accessValue: await deriveGroupAccessValue(key) })

describe("GroupAgents", () => {
  // Scenario: 渡るものを見てから許可する
  it("オーナーは、渡るものと、抜けた人の商品も対象になることを見てから、鍵の証しを付けてオンにする", async () => {
    viewed(OFF)
    show()
    await click("group-agents-toggle")
    expect(enable).not.toHaveBeenCalled()
    for (const text of [
      /あなたが書いた商品の名前・数量・タグ・メモが渡ります/,
      /サーバーもグループの商品を読める状態/,
      /後で止めても戻りません/,
      /追加・変更.*商品の削除も/,
      /自分では取り消せません.*グループを抜けても、書いた商品は残って使われます/,
      /抜けた人が書いた商品も/,
    ]) {
      expect(within(sheet()).getByText(text)).toBeInTheDocument()
    }
    viewed(WAITING)
    await click("group-agents-confirm")
    await waitFor(() => expect(screen.getByTestId("group-agents-state")).toHaveTextContent("許可を待っています"))
    expect(enable).toHaveBeenCalledWith(await accessOf())
  })

  it("メンバーも、渡るものを見てから許可する。抜けた人の商品の話は出さない", async () => {
    viewed({ ...WAITING, ...asMember, allowedByMe: false })
    show("c")
    await click("group-agents-allow")
    expect(allow).not.toHaveBeenCalled()
    expect(within(sheet()).getByText(/自分では取り消せません/)).toBeInTheDocument()
    expect(within(sheet()).queryByText(/抜けた人が書いた商品も/)).toBeNull()
    viewed({ ...USABLE, ...asMember })
    await click("group-agents-confirm")
    expect(await screen.findByText("使えます")).toBeInTheDocument()
    expect(allow).toHaveBeenCalledWith(await accessOf())
  })

  // Scenario: 許可した後は止め方だけが出る
  it("許可したメンバーには、取り消しも設定の操作も出さず、止め方を出す", async () => {
    viewed({ ...USABLE, ...asMember })
    show("b")
    expect(await screen.findByTestId("group-agents-allowed")).toHaveTextContent(
      "許可しました。止めたいときは、オーナーに頼んでください"
    )
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.queryByRole("switch")).toBeNull()
    expect(screen.getByTestId("group-agents-delete-state")).toHaveTextContent("できません")
  })

  // Scenario: まだの人の名前はオーナーだけに出る
  it("まだの人は、オーナーには名前で、ほかの人には人数で出す", async () => {
    viewed(WAITING)
    show("a")
    expect(await screen.findByTestId("group-agents-pending")).toHaveTextContent("さぶろう")
    cleanup()
    viewed({ ...WAITING, ...asMember })
    show("b")
    expect(await screen.findByTestId("group-agents-pending")).toHaveTextContent("あと 1 人")
    expect(screen.queryByText(/さぶろう/)).toBeNull()
  })

  // Scenario: まだ許可していない人が引き継いでも許可できる
  it("まだ許可していないオーナーにも「許可する」を出す", async () => {
    viewed({ ...WAITING, allowedByMe: false, pendingUserIds: ["b"] })
    show("b")
    expect(await screen.findByTestId("group-agents-allow")).toBeEnabled()
    expect(screen.getByTestId("group-agents-pending")).toHaveTextContent("じろう（あなた）")
  })

  it("削除を許すときだけ、元に戻せないことを確かめる", async () => {
    viewed(USABLE)
    show()
    await click("group-agents-delete")
    expect(setDelete).not.toHaveBeenCalled()
    expect(within(sheet()).getByText(/消した商品は元に戻せません/)).toBeInTheDocument()
    viewed({ ...USABLE, deleteAllowed: true })
    await click("group-agents-confirm")
    // 鍵の証しを作ってから送るので、押した直後にはまだ届いていないことがある
    const access = await accessOf()
    await waitFor(() => expect(setDelete).toHaveBeenLastCalledWith({ ...access, allowed: true }))
    await waitFor(() => expect(screen.getByTestId("group-agents-delete")).toBeChecked())
    viewed(USABLE)
    await click("group-agents-delete")
    expect(setDelete).toHaveBeenLastCalledWith({ groupId: GROUP, allowed: false })
    await waitFor(() => expect(screen.getByTestId("group-agents-delete")).not.toBeChecked())
  })

  it("オフにするのに鍵は要らない", async () => {
    state.keyring = null
    viewed(USABLE)
    show()
    await click("group-agents-toggle")
    viewed(OFF)
    await click("group-agents-confirm")
    await waitFor(() => expect(screen.getByTestId("group-agents-state")).toHaveTextContent("オフ"))
    expect(disable).toHaveBeenCalledWith({ groupId: GROUP })
  })

  it("鍵を持たない端末では、許可を送らずに理由を出す", async () => {
    state.keyring = { withCurrentKey: async () => null }
    viewed({ ...WAITING, ...asMember, allowedByMe: false })
    show("c")
    await click("group-agents-allow")
    await click("group-agents-confirm")
    expect(await screen.findByTestId("group-agents-confirm-error")).not.toBeEmptyDOMElement()
    expect(allow).not.toHaveBeenCalled()
  })

  it("断られたら理由を出し、今の状態を読み直す", async () => {
    viewed({ ...WAITING, ...asMember, allowedByMe: false })
    show("c")
    await click("group-agents-allow")
    allow.mockRejectedValue(serverError("E2EE_GROUP_AGENTS_OFF", "PRECONDITION_FAILED"))
    viewed({ ...OFF, ...asMember })
    await click("group-agents-confirm")
    expect(await screen.findByTestId("group-agents-confirm-error")).not.toBeEmptyDOMElement()
    expect(screen.getByTestId("group-agents-state")).toHaveTextContent("オフ")
  })

  it("メンバーの顔ぶれが替わったら読み直す", async () => {
    viewed(USABLE)
    const { rerender } = show()
    expect(await screen.findByText("使えます")).toBeInTheDocument()
    viewed({ ...WAITING, pendingUserIds: ["d"] })
    rerender(<GroupAgents groupId={GROUP} userId="a" members={[...MEMBERS, { userId: "d", name: "しろう" }]} />)
    expect(await screen.findByText(/しろう/)).toBeInTheDocument()
  })

  it.each([
    ["この環境で使えない", { ...OFF, serverOn: false }],
    ["暗号化が済んでいない", { ...OFF, encrypted: false }],
    ["この環境で使えず、オーナーでない", { ...USABLE, ...asMember, serverOn: false }],
  ])("%sなら、何も出さない", async (_label, view) => {
    viewed(view)
    const { container } = show()
    await waitFor(() => expect(get.mock.settledResults[0]?.type).toBe("fulfilled"))
    expect(container).toBeEmptyDOMElement()
  })

  it("この環境で使えなくても、オンのまま残っていれば、オーナーは止められる", async () => {
    viewed({ ...USABLE, serverOn: false })
    show()
    expect(await screen.findByTestId("group-agents-toggle")).toHaveTextContent("オフにする")
    expect(screen.queryByTestId("group-agents-delete")).toBeNull()
  })

  it("オフラインの間は読まず、何も出さない", () => {
    const { container } = show("a", { disabled: true })
    expect(get).not.toHaveBeenCalled()
    expect(container).toBeEmptyDOMElement()
  })

  describe("状態を読めないとき（#455）", () => {
    const retry = () => screen.findByTestId("group-agents-load-retry")

    it("欄に、読めなかったことと読み直すボタンだけを出し、読めたら今の状態と操作を出す", async () => {
      get.mockRejectedValue(new Error("failed"))
      show()
      expect(await screen.findByRole("alert")).toHaveTextContent("外部のエージェントの設定を読み込めませんでした")
      expect(screen.getByRole("region", { name: "外部のエージェント" })).toBeInTheDocument()
      expect(screen.getAllByRole("button")).toEqual([await retry()])
      expect(await retry()).toHaveTextContent("もう一度読み込む")
      expect(screen.queryByTestId("group-agents-state")).toBeNull()
      expect(screen.queryByRole("switch")).toBeNull()

      viewed(USABLE)
      await click("group-agents-load-retry")
      expect(await screen.findByTestId("group-agents-toggle")).toHaveTextContent("オフにする")
      expect(screen.queryByTestId("group-agents-load-error")).toBeNull()
    })

    it("読み直している間は欄を残して押せなくし、また読めなければ、もう一度押せる", async () => {
      get.mockRejectedValue(new Error("failed"))
      show()
      await retry()
      let fail: (error: Error) => void = () => {}
      get.mockReturnValue(new Promise((_, reject) => (fail = reject)) as never)
      await click("group-agents-load-retry")
      await waitFor(async () => expect(await retry()).toBeDisabled())
      expect(screen.getByTestId("group-agents-load-error")).toBeInTheDocument()
      fail(new Error("failed"))
      await waitFor(async () => expect(await retry()).toBeEnabled())
    })

    it("読めなかった後にオフラインになったら、読み直すボタンを押せない", async () => {
      get.mockRejectedValue(new Error("failed"))
      const { rerender } = show()
      await retry()
      rerender(<GroupAgents groupId={GROUP} userId="a" members={MEMBERS} disabled />)
      expect(await retry()).toBeDisabled()
    })

    it("前に読めていれば、読み直しに失敗しても、前の状態を出し続ける", async () => {
      viewed(USABLE)
      const { client } = show()
      await screen.findByTestId("group-agents-toggle")
      get.mockRejectedValue(new Error("failed"))
      await client.refetchQueries()
      expect(screen.getByTestId("group-agents-state")).toHaveTextContent("使えます")
      expect(screen.queryByTestId("group-agents-load-error")).toBeNull()
    })
  })
})

describe("GroupAgentsLeaveNotice", () => {
  // Scenario: 抜ける前に商品が残ることを知らせる
  it("オンのグループでだけ、書いた商品が残って使われることを出す", async () => {
    viewed(WAITING)
    renderWithQuery(<GroupAgentsLeaveNotice groupId={GROUP} userId="b" />)
    expect(await screen.findByTestId("group-agents-leave-notice")).toHaveTextContent(
      "書いた商品はグループに残り、残った全員が許可していれば、エージェントからも使われます"
    )
    cleanup()
    get.mockClear()
    viewed(OFF)
    const { container } = renderWithQuery(<GroupAgentsLeaveNotice groupId={GROUP} userId="b" />)
    await waitFor(() => expect(get.mock.settledResults[0]?.type).toBe("fulfilled"))
    expect(container).toBeEmptyDOMElement()
  })
})
