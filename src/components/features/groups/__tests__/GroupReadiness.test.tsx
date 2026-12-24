import { cleanup, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { server } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { renderWithQuery } from "./inviteTestkit"

/** 準備がまだの人の表示（#300 の 2.7） */
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
  }
})

import { GroupReadiness } from "../GroupReadiness"

const { getState } = server.api.groupKeys
const members = [
  { userId: "me", name: "はなこ" },
  { userId: "taro", name: "たろう" },
  { userId: "jiro", name: "じろう" },
]
const groupState = (notReady: string[], over: Record<string, unknown> = {}) =>
  getState.mockResolvedValue({
    state: "plain", startAllowed: true, currentKeyId: null, rotationNeeded: false, chain: [],
    members: members.map(({ userId }) => ({
      userId, ready: !notReady.includes(userId), publicKey: null, memberProof: null, hasWrap: false,
    })),
    ...over,
  } as never)
const show = (props = {}) => renderWithQuery(<GroupReadiness groupId="g1" userId="me" members={members} {...props} />)

beforeEach(() => void getState.mockReset())
afterEach(cleanup)

describe("GroupReadiness", () => {
  // Scenario: 準備がまだの人の名前が出る
  it("準備がまだの人の名前と、そろうとどうなるかを出す", async () => {
    groupState(["taro"])
    show()
    expect(await screen.findByTestId("group-readiness")).toHaveTextContent(
      "まだ準備ができていない人: たろう。全員がアプリを開くと、このグループのデータが暗号化されます"
    )
  })

  it("何人かいれば並べ、自分なら分かるようにする", async () => {
    groupState(["me", "jiro"])
    show()
    expect(await screen.findByTestId("group-readiness")).toHaveTextContent("はなこ（あなた）、じろう。")
  })

  it.each([
    ["全員の準備がそろった", [], {}],
    ["スイッチが off", ["taro"], { startAllowed: false }],
    ["切り替えが始まった", ["taro"], { state: "switching" }],
    ["もうメンバーの一覧にいない人だけがまだ", ["gone"], {}],
  ])("%s なら出さない", async (_, notReady, over) => {
    groupState(notReady, over)
    const { container } = show()
    await waitFor(() => expect(getState).toHaveBeenCalled())
    await getState.mock.results[0].value
    expect(container).toBeEmptyDOMElement()
  })

  it("オフラインなら尋ねない", () => {
    show({ disabled: true })
    expect(getState).not.toHaveBeenCalled()
  })
})
