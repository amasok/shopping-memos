import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** 暗号化したグループの招待のシートの中身（#300 の 2.6） */
vi.mock("../EmailInvites", () => ({ EmailInvites: () => <p>メールの招待</p> }))
vi.mock("../GroupQrCode", () => ({
  GroupQrCode: ({ onClose }: { onClose: () => void }) => <button onClick={onClose}>QR を閉じる</button>,
}))

import { EncryptedInvites } from "../EncryptedInvites"

const onQrClosed = vi.fn()
const openQr = async () => {
  const view = render(<EncryptedInvites groupId="g1" userId="owner" onQrClosed={onQrClosed} />)
  expect(screen.getByText("メールの招待")).toBeInTheDocument()
  fireEvent.click(screen.getByTestId("group-qr-open"))
  await screen.findByText("QR を閉じる")
  expect(onQrClosed).not.toHaveBeenCalled()
  return view
}
beforeEach(() => onQrClosed.mockReset())
afterEach(cleanup)

describe("EncryptedInvites", () => {
  it("QR コードを閉じると、参加した人を読み直し、押したボタンにフォーカスを戻す", async () => {
    await openQr()
    fireEvent.click(screen.getByText("QR を閉じる"))
    expect(onQrClosed).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByTestId("group-qr-open")).toHaveFocus())
  })

  it("QR コードを出したままシートごと閉じても、参加した人を読み直す", async () => {
    const { unmount } = await openQr()
    unmount()
    expect(onQrClosed).toHaveBeenCalledTimes(1)
  })

  it("オフラインでは、QR コードを表示できない（#438）", () => {
    render(<EncryptedInvites groupId="g1" userId="owner" disabled onQrClosed={onQrClosed} />)
    expect(screen.getByTestId("group-qr-open")).toBeDisabled()
  })

  it("QR コードを開いていなければ、閉じても読み直さない", () => {
    render(<EncryptedInvites groupId="g1" userId="owner" onQrClosed={onQrClosed} />).unmount()
    expect(onQrClosed).not.toHaveBeenCalled()
  })
})
