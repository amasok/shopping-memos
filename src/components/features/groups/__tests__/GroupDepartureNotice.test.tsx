import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, screen, waitFor } from "@testing-library/react"
import { renderWithQuery } from "./inviteTestkit"

const h = vi.hoisted(() => ({ groupNotice: vi.fn() }))
vi.mock("@/infrastructure/trpc/client", () => {
  const client = { accountDeletion: { groupNotice: { query: (input: unknown) => h.groupNotice(input) } } }
  return { trpc: { useUtils: () => ({ client }) } }
})

import { GroupDepartureNotice } from "../GroupDepartureNotice"

const executeAfter = new Date("2027-01-07T03:00:00Z")
const notice = () => screen.queryByTestId("group-departure-notice")

beforeEach(() => h.groupNotice.mockReset())
afterEach(cleanup)

describe("グループの画面の退会の知らせ（#360）", () => {
  // Scenario: 消えるグループの画面に日付が出る
  it("消えるグループには、消える日を出す", async () => {
    h.groupNotice.mockResolvedValue({ kind: "deletion", executeAfter })
    renderWithQuery(<GroupDepartureNotice groupId="g1" userId="u1" />)
    await waitFor(() =>
      expect(notice()).toHaveTextContent("オーナーが退会を申し込んだため、このグループは 1月7日 以降に消えます。")
    )
    expect(h.groupNotice).toHaveBeenCalledWith({ groupId: "g1" })
  })

  // Scenario: 残るメンバーに知らせが届く
  it("鍵を持つ最後の人が抜けるグループには、読めなくなる日と、鍵の受け取り方を出す", async () => {
    h.groupNotice.mockResolvedValue({ kind: "key-loss", executeAfter })
    renderWithQuery(<GroupDepartureNotice groupId="g1" userId="u1" />)
    await waitFor(() => expect(notice()).toHaveTextContent("1月7日 以降に、このグループのデータを読めなくなることがあります"))
    expect(notice()).toHaveTextContent("「鍵を渡してもらう」を押し、承認してもらってください")
  })

  it("知らせることがないとき・尋ねるのに失敗したときは、何も出さない", async () => {
    h.groupNotice.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Failed to fetch"))
    const first = renderWithQuery(<GroupDepartureNotice groupId="g1" userId="u1" />)
    await act(async () => {})
    expect(notice()).toBeNull()
    first.unmount()
    renderWithQuery(<GroupDepartureNotice groupId="g1" userId="u1" />)
    await act(async () => {})
    expect(h.groupNotice).toHaveBeenCalledTimes(2)
    expect(notice()).toBeNull()
  })

  it("オフラインでは尋ねない", async () => {
    renderWithQuery(<GroupDepartureNotice groupId="g1" userId="u1" disabled />)
    await act(async () => {})
    expect(h.groupNotice).not.toHaveBeenCalled()
  })

  it("別のグループに移ったら、前のグループの知らせを出さない", async () => {
    h.groupNotice.mockResolvedValueOnce({ kind: "deletion", executeAfter }).mockResolvedValueOnce(null)
    const view = renderWithQuery(<GroupDepartureNotice groupId="g1" userId="u1" />)
    await waitFor(() => expect(notice()).not.toBeNull())
    view.rerender(<GroupDepartureNotice groupId="g2" userId="u1" />)
    expect(notice()).toBeNull()
  })
})
