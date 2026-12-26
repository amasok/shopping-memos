import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { click, polyfillDialog, server } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { confirmationNumber } from "@/modules/e2ee/domain/crypto"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { setDeviceTimeZone } from "@/test/timeZone"
import { renderWithQuery, serverError } from "./inviteTestkit"

/** 届いた招待の一覧・申し込み・承認待ち（#300 の 2.6） */
const USER = "11111111-1111-4111-8111-111111111111"
const INVITE = "0b8f1c1e-0000-4000-8000-0000000000a1"

const state = vi.hoisted(() => ({ order: [] as string[], keyring: null as unknown, isNoted: false }))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
  }
})
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ sync: async () => void state.order.push("sync"), groupKeyring: state.keyring }),
}))
vi.mock("../GroupEncryptionSetup", () => ({ GroupEncryptionSetup: () => <p>準備</p> }))

import { ReceivedInvites } from "../ReceivedInvites"

const { listReceivedInvites } = server.api.groupKeys
const { requestJoin, decline } = server.api.groupInvites
const invite = (over = {}) => ({
  id: INVITE, inviterName: "たろう", expiresAt: new Date("2026-12-30T10:05:00+09:00"), requested: false, ...over,
})
const received = (...invites: ReturnType<typeof invite>[]) => listReceivedInvites.mockResolvedValue(invites as never)

let device: TestDevice
const onChanged = vi.fn()
const show = (props = {}) => renderWithQuery(<ReceivedInvites userId={USER} onChanged={onChanged} {...props} />)

beforeAll(polyfillDialog)
beforeEach(async () => {
  device = await createDeviceKeys(USER)
  state.order = []
  state.keyring = {
    openOwnIdentity: async () => device.identity,
    noteJoinRequest: async (id: string) => {
      state.order.push(`note ${id}`)
      state.isNoted = true
    },
    hasJoinRequest: async () => state.isNoted,
  }
  state.isNoted = false
  onChanged.mockReset()
  listReceivedInvites.mockReset()
  requestJoin.mockReset().mockImplementation((async () => {
    state.order.push("request")
    received(invite({ requested: true }))
  }) as never)
  decline.mockReset().mockResolvedValue(undefined as never)
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe("ReceivedInvites", () => {
  it("招待が届いていなければ、何も出さない", async () => {
    received()
    const { container } = show()
    await waitFor(() => expect(listReceivedInvites).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it("期限は、端末の時刻帯によらず日本時間で出す", async () => {
    setDeviceTimeZone()
    received(invite())
    show()
    expect(await screen.findByText("2026年12月30日 10:05まで有効")).toBeInTheDocument()
  })

  it("オフラインの間は読まない", () => {
    show({ disabled: true })
    expect(listReceivedInvites).not.toHaveBeenCalled()
  })

  // Scenario: 承認されるまでデータもグループの名前も取れない
  it("「参加する」で申し込み、「承認を待っています」と自分の確認番号を出す", async () => {
    received(invite())
    show()
    expect(await screen.findByText("たろうさんからグループに招待されています")).toBeInTheDocument()
    expect(screen.queryByTestId("confirmation-number")).toBeNull()
    await click("received-invite-join")
    expect(await screen.findByText("承認を待っています")).toBeInTheDocument()
    expect(screen.getByTestId("confirmation-number")).toHaveTextContent(
      await confirmationNumber(USER, device.identity.publicKey)
    )
    expect(requestJoin).toHaveBeenCalledWith({
      inviteId: INVITE, identityProof: device.identity.proof, publicKey: device.identity.publicKey,
    })
    // 今のグループを知ってから、申し込みを端末に記録し、その後に送る
    expect(state.order).toEqual(["sync", `note ${INVITE}`, "request"])
    expect(screen.queryByTestId("received-invite-join")).toBeNull()
  })

  // Scenario: 参加する前に見せて、参加で許可になる（#428）
  it("外部のエージェントを使うグループなら、参加の前に説明を出し、見せた印を付けて申し込む", async () => {
    received(invite({ agentsOn: true }))
    show()
    const notice = await screen.findByTestId("received-invite-agents")
    for (const text of [
      "エージェントの会社に渡ります", "自分では取り消せません", "止められるのはオーナーだけ", "消されることもあります",
      "グループを抜けても、書いた商品は残って使われます",
    ]) {
      expect(notice).toHaveTextContent(text)
    }
    await click("received-invite-join")
    await waitFor(() => expect(requestJoin).toHaveBeenCalledWith(expect.objectContaining({ agentsAcknowledged: true })))
  })

  it("使わないグループなら、説明も印も付けない", async () => {
    received(invite({ agentsOn: false }))
    show()
    await click("received-invite-join")
    await waitFor(() => expect(requestJoin).toHaveBeenCalled())
    expect(screen.queryByTestId("received-invite-agents")).toBeNull()
    expect(requestJoin.mock.calls[0][0].agentsAcknowledged).toBeUndefined()
  })

  it("公開鍵の準備がまだなら、送らずに準備を求める", async () => {
    state.keyring = { openOwnIdentity: async () => null, noteJoinRequest: vi.fn() }
    received(invite())
    show()
    await click("received-invite-join")
    expect(await screen.findByRole("alert")).toHaveTextContent("先に、グループの暗号化の準備をしてください")
    expect(requestJoin).not.toHaveBeenCalled()
  })

  it("応答が届かなくても、申し込みが入っていれば承認待ちにする", async () => {
    received(invite())
    show()
    requestJoin.mockImplementation((async () => {
      received(invite({ requested: true }))
      throw new Error("network")
    }) as never)
    await click("received-invite-join")
    expect(await screen.findByText("承認を待っています")).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
  })

  it("押したときに招待がなくなっていたら、理由を出して一覧から外す", async () => {
    received(invite())
    show()
    requestJoin.mockImplementation((async () => {
      received()
      throw serverError("E2EE_GROUP_INVITE_INVALID")
    }) as never)
    await click("received-invite-join")
    await waitFor(() => expect(screen.queryByTestId("received-invite")).toBeNull())
    expect(screen.getByRole("alert")).toHaveTextContent("この招待は使えなくなりました")
  })

  it("承認を待つ間だけ読み直し、招待がなくなったらグループの一覧を読み直す", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
    received(invite({ requested: true }))
    show()
    await screen.findByText("承認を待っています")
    expect(onChanged).not.toHaveBeenCalled()
    received()
    await act(() => vi.advanceTimersByTimeAsync(15_000))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    const calls = listReceivedInvites.mock.calls.length
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(listReceivedInvites).toHaveBeenCalledTimes(calls)
  })

  it("断るときは確かめてから送る", async () => {
    received(invite())
    show()
    await click("received-invite-decline")
    expect(decline).not.toHaveBeenCalled()
    received()
    await act(async () => void fireEvent.click(screen.getAllByRole("button", { name: "断る" }).at(-1)!))
    expect(decline).toHaveBeenCalledWith({ inviteId: INVITE })
    await waitFor(() => expect(screen.queryByTestId("received-invite")).toBeNull())
  })

  it("この端末に申し込みの記録がなければ、承認待ちでも、この端末から申し込み直せる", async () => {
    received(invite({ requested: true }))
    show()
    expect(await screen.findByText("承認を待っています")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "この端末でも受け取る" })).toBeInTheDocument()
    await click("received-invite-join")
    expect(state.order).toEqual(["sync", `note ${INVITE}`, "request"])
    await waitFor(() => expect(screen.queryByTestId("received-invite-join")).toBeNull())
    expect(screen.getByText("承認を待っています")).toBeInTheDocument()
  })

  it("リンクや別の文に見える名前は、メールと同じく整えて出す", async () => {
    received(invite({ inviterName: "運営 https://evil.example" }))
    show()
    expect(await screen.findByText("メンバーさんからグループに招待されています")).toBeInTheDocument()
  })

  it("招待した人の名前は、文字としてだけ出す", async () => {
    received(invite({ inviterName: "<img src=x onerror=alert(1)>" }))
    const { container } = show()
    expect(await screen.findByText(/<img src=x/)).toBeInTheDocument()
    expect(container.querySelector("img")).toBeNull()
  })
})
