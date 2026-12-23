import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { click, server } from "@/components/features/e2ee/__tests__/fakeE2ee"
import type { QrCameraHandlers } from "@/lib/qr/qrCamera"
import {
  formatQrInvite,
  generateGroupKey,
  generateQrSecret,
  toBase64Url,
  wrapForQr,
  type GroupKey,
} from "@/modules/e2ee/domain/crypto"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { renderWithQuery, serverError } from "./inviteTestkit"

/** QR コード・申し込み・承認の画面の、途中で閉じる・二重に押す・秘密が出ないこと（#300 の 2.6） */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const INVITE = "0b8f1c1e-0000-4000-8000-0000000000a1"

const state = vi.hoisted(() => ({
  keyring: null as unknown,
  sync: vi.fn(async () => {}),
  ownKey: null as unknown,
  camera: null as unknown,
  cameraStarts: 0,
  encoded: [] as string[],
}))
vi.mock("qr", async (importOriginal) => {
  const actual = await importOriginal<typeof import("qr")>()
  return {
    default: (...args: Parameters<typeof actual.default>) => {
      state.encoded.push(args[0])
      return (actual.default as (...a: unknown[]) => unknown)(...args)
    },
  }
})
vi.mock("@/lib/qr/qrCamera", () => ({
  startQrCamera: (_: unknown, handlers: unknown) => {
    state.camera = handlers
    state.cameraStarts++
    return () => {}
  },
}))
vi.mock("@/modules/e2ee/infrastructure/deviceKeys", () => ({ deviceKeys: { currentKey: () => state.ownKey } }))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
  }
})
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ sync: state.sync, groupKeyring: state.keyring, requestCounts: new Map() }),
}))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }))
vi.mock("../GroupEncryptionSetup", () => ({ GroupEncryptionSetup: () => <p>準備の部品</p> }))

import { GroupQrCode } from "../GroupQrCode"
import { GroupQrScanner } from "../GroupQrScanner"
import { JoinRequests } from "../JoinRequests"
import { ReceivedInvites } from "../ReceivedInvites"

const { openQr, joinByQr, createQr, closeQr, listRequests, approve, requestJoin } = server.api.groupInvites
const { listReceivedInvites } = server.api.groupKeys
let device: TestDevice
let key: GroupKey
let secretText: string
const onJoined = vi.fn()

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((ok, ng) => {
    resolve = ok
    reject = ng
  })
  return { promise, resolve, reject }
}

const read = async (value: string) => act(async () => void (state.camera as QrCameraHandlers).onText(value))
async function scanner() {
  const view = renderWithQuery(<GroupQrScanner userId={USER} onJoined={onJoined} onClose={() => {}} />)
  await screen.findByLabelText("カメラの映像")
  // 映像が出てから、カメラを使い始めるまで待つ
  await waitFor(() => expect(state.camera).not.toBeNull())
  return view
}

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  key = generateGroupKey(GROUP, 1)
  state.encoded = []
  state.camera = null
  state.cameraStarts = 0
  state.sync.mockReset().mockResolvedValue(undefined)
  state.ownKey = { version: 1, key: device.dataKey }
  state.keyring = {
    openOwnIdentity: async () => device.identity,
    getView: () => ({ currentKey: () => null, isMember: () => false }),
    withCurrentKey: (_: string, work: (k: GroupKey) => unknown) => work(key),
    noteJoinRequest: async () => {},
    hasJoinRequest: async () => true,
  }
  onJoined.mockReset()
  const secret = generateQrSecret()
  secretText = formatQrInvite(secret)
  const wrapped = await wrapForQr(secret, key)
  openQr.mockReset().mockResolvedValue({
    groupId: GROUP, name: "家族", keyId: key.keyId, wrapped,
    chain: [{ keyId: key.keyId, version: 1, previousWrapped: null }],
  } as never)
  joinByQr.mockReset().mockResolvedValue({ groupId: GROUP } as never)
  createQr.mockReset().mockResolvedValue({ id: "qr-1" } as never)
  closeQr.mockReset().mockResolvedValue(undefined as never)
  listRequests.mockReset()
  approve.mockReset()
  requestJoin.mockReset()
  listReceivedInvites.mockReset()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("QR コードを読む画面", () => {
  it("読んだ直後に閉じると、後から包みが届いても参加しない", async () => {
    const opened = deferred<never>()
    const response = await openQr({ lookupValue: "x" })
    openQr.mockReset().mockReturnValue(opened.promise as never)
    const { unmount } = await scanner()
    await read(secretText)
    await waitFor(() => expect(openQr).toHaveBeenCalled())
    unmount()
    await act(async () => opened.resolve(response as never))
    expect(joinByQr).not.toHaveBeenCalled()
    expect(onJoined).not.toHaveBeenCalled()
  })

  it("参加中に閉じて失敗したら、参加できたことにしない", async () => {
    const joining = deferred<never>()
    joinByQr.mockReturnValue(joining.promise as never)
    const { unmount } = await scanner()
    await read(secretText)
    await click("qr-join")
    unmount()
    await act(async () => joining.reject(serverError("E2EE_GROUP_QR_INVALID")))
    expect(state.sync).toHaveBeenCalled()
    expect(onJoined).not.toHaveBeenCalled()
  })

  it("「参加する」を続けて押しても、参加は 1 回だけ送る", async () => {
    joinByQr.mockReturnValue(deferred<never>().promise as never)
    await scanner()
    await read(secretText)
    const button = await screen.findByTestId("qr-join")
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(button).toBeDisabled())
    expect(joinByQr).toHaveBeenCalledTimes(1)
  })

  it("確かめた後に QR が閉じられたら、参加できず、理由を出して読み直せる。秘密は画面とログに出ない", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name))
    joinByQr.mockRejectedValue(serverError("E2EE_GROUP_QR_INVALID"))
    const { container, client } = await scanner()
    await read(secretText)
    await click("qr-join")
    expect(await screen.findByTestId("qr-join-error")).toHaveTextContent("この QR コードは使えません")
    expect(onJoined).not.toHaveBeenCalled()
    const seen = [
      container.innerHTML,
      JSON.stringify(client.getQueryCache().getAll().map(({ queryKey, state }) => [queryKey, state.data])),
      JSON.stringify(logs.flatMap((spy) => spy.mock.calls)),
    ].join()
    for (const hidden of [secretText.split(":").at(-1)!, toBase64Url(key.raw)]) expect(seen).not.toContain(hidden)
    await click("qr-scan-again")
    expect(await screen.findByLabelText("カメラの映像")).toBeInTheDocument()
    expect(state.cameraStarts).toBe(2)
  })
})

describe("QR コードの表示", () => {
  it.each([
    ["作れたとき", () => {}, "group-qr-code"],
    ["作れないとき", () => createQr.mockReset().mockRejectedValue(new Error("network")), "group-qr-error"],
  ])("%s、秘密とグループの鍵は、送る値・画面の文字・キャッシュ・ログに出ない", async (_, arrange, shown) => {
    arrange()
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name))
    const view = renderWithQuery(<GroupQrCode groupId={GROUP} userId={USER} onClose={() => {}} />)
    await screen.findByTestId(shown)
    // 図にできたときは、図にした文字列から秘密を取れている
    expect(state.encoded).toHaveLength(shown === "group-qr-code" ? 1 : 0)
    const secret = state.encoded[0]?.split(":").at(-1) ?? "shopping-memos-join"
    const seen = [
      view.container.innerHTML,
      JSON.stringify(createQr.mock.calls),
      JSON.stringify(view.client.getQueryCache().getAll().map(({ queryKey, state }) => [queryKey, state.data])),
      JSON.stringify(view.client.getMutationCache().getAll()),
      JSON.stringify(logs.flatMap((spy) => spy.mock.calls)),
    ].join()
    expect(seen).not.toContain(secret)
    expect(seen).not.toContain(toBase64Url(key.raw))
  })
})

describe("二重に押す", () => {
  it("「承認」を続けて押しても、承認は 1 回だけ送る", async () => {
    listRequests.mockResolvedValue([
      { userId: USER, kind: "join", publicKey: device.identity.publicKey, name: "じろう", email: "jiro@example.com" },
    ] as never)
    approve.mockReturnValue(deferred<never>().promise as never)
    renderWithQuery(<JoinRequests groupId={GROUP} userId="owner" onApproved={() => {}} />)
    const button = await screen.findByTestId("join-request-approve")
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(approve).toHaveBeenCalled())
    await act(async () => {})
    expect(approve).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("join-request-reject")).toBeDisabled()
  })

  it("「参加する」を続けて押しても、申し込みは 1 回だけ送る", async () => {
    listReceivedInvites.mockResolvedValue([
      { id: INVITE, inviterName: "たろう", expiresAt: new Date(), requested: false },
    ] as never)
    requestJoin.mockReturnValue(deferred<never>().promise as never)
    renderWithQuery(<ReceivedInvites userId={USER} onChanged={() => {}} />)
    const button = await screen.findByTestId("received-invite-join")
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(requestJoin).toHaveBeenCalled())
    await act(async () => {})
    expect(requestJoin).toHaveBeenCalledTimes(1)
  })
})
