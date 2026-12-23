import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

/** 鍵の渡し方の案内（#300 の 2.7） */
vi.mock("../GroupQrCode", () => ({
  GroupQrCode: ({ purpose, isOwner, onClose }: { purpose: string; isOwner?: boolean; onClose: () => void }) => (
    <button type="button" onClick={onClose}>{`QR の部品 ${purpose}${isOwner ? " オーナー" : ""}`}</button>
  ),
}))

import { GroupKeyHandover } from "../GroupKeyHandover"

afterEach(cleanup)

describe("GroupKeyHandover", () => {
  it("相手に押してもらうボタンの名前と、承認の出る場所を案内する", () => {
    render(<GroupKeyHandover groupId="g1" userId="me" />)
    expect(screen.getByRole("heading", { name: "ほかのメンバーに鍵を渡す" })).toHaveFocus()
    expect(screen.getByTestId("group-key-handover")).toHaveTextContent("「鍵を渡してもらう」を押してもらう")
    expect(screen.queryByText(/鍵を持っている人がほかにいません/)).toBeNull()
  })

  it("渡すまで抜けられないと断られたときは、その理由を出す", () => {
    render(<GroupKeyHandover groupId="g1" userId="me" isRequired />)
    expect(screen.getByRole("heading", { name: "先に、ほかのメンバーに鍵を渡してください" })).toHaveFocus()
    expect(screen.getByText(/鍵を持っている人がほかにいません/)).toBeInTheDocument()
  })

  it("その場にいる人には QR コードで渡せ、閉じると押したボタンに戻る", async () => {
    render(<GroupKeyHandover groupId="g1" userId="me" />)
    fireEvent.click(screen.getByTestId("handover-qr-open"))
    const qr = await screen.findByText("QR の部品 rekey")
    await act(async () => fireEvent.click(qr))
    await waitFor(() => expect(screen.getByTestId("handover-qr-open")).toHaveFocus())
  })

  it("オーナーの QR コードであることを、QR コードの部品に伝える", async () => {
    render(<GroupKeyHandover groupId="g1" userId="me" isOwner />)
    fireEvent.click(screen.getByTestId("handover-qr-open"))
    expect(await screen.findByText("QR の部品 rekey オーナー")).toBeInTheDocument()
  })

  it("オフラインなら QR コードを作れない", () => {
    render(<GroupKeyHandover groupId="g1" userId="me" disabled />)
    expect(screen.getByTestId("handover-qr-open")).toBeDisabled()
  })
})
