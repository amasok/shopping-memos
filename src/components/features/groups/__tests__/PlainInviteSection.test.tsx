import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setDeviceTimeZone } from "@/test/timeZone"

/** 8 文字のコードでの招待（#388 でグループの詳細から移した） */
const h = vi.hoisted(() => ({ regenerate: vi.fn(), setEnabled: vi.fn() }))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: vi.fn() }) }))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = (fn: (input: unknown) => Promise<unknown>) => ({
    useMutation: ({ onSuccess }: { onSuccess: () => void }) => ({
      mutateAsync: async (input: unknown) => {
        await fn(input)
        onSuccess()
      },
    }),
  })
  return { trpc: { identity: { regenerateInviteCode: mutation(h.regenerate), setInviteEnabled: mutation(h.setEnabled) } } }
})

import { PlainInviteSection, PlainInviteSheetContent } from "../PlainInviteSection"

const group = { id: "g1", name: "家族", inviteCode: "ABCDEFGH", inviteEnabled: true, inviteCodeExpiresAt: "2100-01-01T00:00:00Z" }
const expired = { ...group, inviteCodeExpiresAt: "2000-01-01T00:00:00Z" }
const onChanged = vi.fn()
const writeText = vi.fn(async () => {})
const click = (target: HTMLElement) => act(async () => void fireEvent.click(target))

beforeEach(() => {
  for (const fn of [h.regenerate, h.setEnabled, onChanged, writeText]) fn.mockClear()
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText }, share: undefined }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("PlainInviteSection", () => {
  const show = (props = {}) => render(<PlainInviteSection group={group} disabled={false} onChanged={onChanged} {...props} />)

  it("コードをコピーし、再発行と受け付けの切り替えをグループの ID で送って、変わったことを伝える", async () => {
    show()
    await click(screen.getByTestId("group-invite-copy"))
    expect(writeText).toHaveBeenCalledWith("ABCDEFGH")
    await click(screen.getByTestId("group-invite-regenerate"))
    expect(h.regenerate).toHaveBeenCalledWith({ groupId: "g1" })
    await click(screen.getByTestId("group-invite-toggle"))
    expect(h.setEnabled).toHaveBeenCalledWith({ groupId: "g1", enabled: false })
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  it("期限が切れたらコピーできず、再発行はできる。オフラインでは再発行も切り替えもできない", () => {
    show({ group: expired })
    expect(screen.getByTestId("group-invite-expired")).toBeInTheDocument()
    expect(screen.getByTestId("group-invite-copy")).toBeDisabled()
    expect(screen.getByTestId("group-invite-regenerate")).toBeEnabled()
    cleanup()
    show({ disabled: true })
    expect(screen.getByTestId("group-invite-regenerate")).toBeDisabled()
    expect(screen.getByTestId("group-invite-toggle")).toBeDisabled()
  })
})

it("期限は、端末の時刻帯によらず日本時間で出す", async () => {
  setDeviceTimeZone()
  render(<PlainInviteSection group={group} disabled={false} onChanged={onChanged} />)
  expect(screen.getByTestId("group-invite-expiry")).toHaveTextContent(/^1\/1 09:00まで有効$/)
  cleanup()
  render(<PlainInviteSheetContent group={group} />)
  expect(screen.getByText("1/1 09:00まで有効")).toBeInTheDocument()
  await click(screen.getByRole("button", { name: "共有" }))
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("ABCDEFGH（1/1 09:00まで有効）"))
})

describe("PlainInviteSheetContent", () => {
  it("コードをコピーでき、共有の機能がなければ誘う文をコピーする", async () => {
    render(<PlainInviteSheetContent group={group} />)
    await click(screen.getByRole("button", { name: "コピー" }))
    expect(writeText).toHaveBeenLastCalledWith("ABCDEFGH")
    expect(screen.getByRole("button", { name: "コピーしました" })).toBeInTheDocument()
    await click(screen.getByRole("button", { name: "共有" }))
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("「家族」に参加しませんか？\n招待コード: ABCDEFGH（"))
  })

  it("止めているか、期限が切れていたら、コードを出さずに理由を出す", () => {
    const { rerender } = render(<PlainInviteSheetContent group={{ ...group, inviteEnabled: false }} />)
    expect(screen.getByText("招待が一時停止中です")).toBeInTheDocument()
    rerender(<PlainInviteSheetContent group={expired} />)
    expect(screen.getByText("招待コードの有効期限が切れています")).toBeInTheDocument()
    expect(screen.queryByText("ABCDEFGH")).toBeNull()
  })
})
