import "fake-indexeddb/auto"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { readResetCopyView, retirePersonalData, saveResetCopy } from "@/infrastructure/sync/resetCopy"
import { deleteUserDb, getUserDb } from "@/lib/db/userDb"
import { generateDeviceCopyKey } from "@/modules/e2ee/domain/crypto"
import { newValueKey } from "@/test/valueKey"

/** 作り直しの待ちの写しがある端末のログアウト（#299 の 3.7） */
const A = "user-a"
const state = vi.hoisted(() => ({ signOut: vi.fn(async () => undefined), sync: vi.fn(async () => {}), errors: [] as string[] }))
const session = { data: { user: { id: A, name: "A", email: "a@example.com" } }, isPending: false, error: null }
vi.mock("@/infrastructure/auth/client", () => ({
  authClient: { useSession: () => ({ ...session, refetch: async () => {} }), signOut: state.signOut, revokeSessions: state.signOut },
}))
vi.mock("@/lib/db/guestData", () => ({ ensureGuestDataMigrated: async () => true, clearLoginScopedState: () => {} }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ engine: {}, sync: state.sync }) }))

import { useLogoutFlow } from "@/components/features/sync/LogoutConfirmDialog"
import { polyfillDialog } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { userDbExists } from "@/lib/auth/deviceCleanup"
import { AuthProvider, useAuth } from "../AuthContext"

function Probe() {
  const { logout } = useAuth()
  const flow = useLogoutFlow({
    title: "ログアウト",
    message: "ログアウトしますか",
    confirmLabel: "ログアウトする",
    disabled: false,
    onLogout: logout,
    onError: () => state.errors.push("error"),
  })
  return (
    <>
      <button onClick={() => void flow.start()}>start</button>
      <button onClick={() => void logout().catch((error: Error) => state.errors.push(error.name))}>direct</button>
      {flow.dialogs}
    </>
  )
}
const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole("button", { name, hidden: true })))

let assign: ReturnType<typeof vi.fn>
beforeAll(polyfillDialog)
beforeEach(async () => {
  localStorage.clear()
  state.signOut.mockClear()
  state.errors.length = 0
  vi.stubGlobal("caches", { delete: vi.fn(async () => true) })
  assign = vi.fn()
  Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, assign } })
  const at = new Date()
  await getUserDb(A).tags.add({ id: "t1", name: "食品", createdAt: at, updatedAt: at } as never)
  await saveResetCopy(getUserDb(A), A, await newValueKey(1))
  await act(async () => {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>
    )
  })
})
afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  await deleteUserDb(A)
})

describe("作り直しの待ちの写しがある端末", () => {
  it("ログアウトの前に確かめ、確かめるまでユーザーの DB は消えない", async () => {
    await press("start")
    expect(
      await screen.findByText("作り直しの待ちのデータがこの端末にあります。ログアウトすると消え、戻せません")
    ).toBeInTheDocument()
    await press("キャンセル")
    expect(state.signOut).not.toHaveBeenCalled()
    expect(await userDbExists(A)).toBe(true)

    await press("start")
    await screen.findByText(/ログアウトすると消え、戻せません/)
    await press("消してログアウトに進む")
    await screen.findByText("ログアウトしますか")
    await press("ログアウトする")
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"))
    expect(await userDbExists(A)).toBe(false)
  })

  it("確かめた後の同期で作り直しに気づき、未送信の変更が写しに移ったら、もう一度確かめる", async () => {
    await getUserDb(A).syncQueue.add({
      id: "q1", seq: 1, entity: "tag", entityId: "t1", type: "create", patch: { name: "食品" },
      clientTime: new Date().toISOString(), retryCount: 0, status: "pending",
    })
    state.sync.mockImplementationOnce(async () => retirePersonalData(getUserDb(A), A, 2, await newValueKey(1)))
    await press("start")
    await screen.findByText(/ログアウトすると消え、戻せません/)
    await press("消してログアウトに進む")
    await screen.findByText("送っていない変更があります")
    await press("同期してからログアウト")
    await screen.findByText(/ログアウトすると消え、戻せません/)
    expect(state.signOut).not.toHaveBeenCalled()
    expect(await readResetCopyView(A)).toMatchObject({ phase: "restore", rowCount: 1 })
  })

  describe("グループの鍵の写しだけがあるとき（#300）", () => {
    const groupCopy = async () => ({
      id: "groupKeyResetCopy" as const, generation: 1, createdAt: new Date(), revision: "r1",
      key: await generateDeviceCopyKey(), sealed: new Uint8Array([1]),
    })
    beforeEach(async () => {
      const store = getUserDb(A).keyStore
      await store.delete("resetCopy")
      await store.put(await groupCopy())
    })

    it("確かめれば、1 回でログアウトできて、DB も消える", async () => {
      await press("start")
      await screen.findByText(/ログアウトすると消え、戻せません/)
      await press("消してログアウトに進む")
      await screen.findByText("ログアウトしますか")
      await press("ログアウトする")
      await waitFor(() => expect(assign).toHaveBeenCalledWith("/"))
      expect(await userDbExists(A)).toBe(false)
    })

    it("確かめた後に個人の行の写しができたら、もう一度確かめる", async () => {
      await press("start")
      await screen.findByText(/ログアウトすると消え、戻せません/)
      await press("消してログアウトに進む")
      await screen.findByText("ログアウトしますか")
      await saveResetCopy(getUserDb(A), A, await newValueKey(1))
      await press("ログアウトする")
      await screen.findByText(/ログアウトすると消え、戻せません/)
      expect(state.signOut).not.toHaveBeenCalled()
      expect(await readResetCopyView(A)).not.toBeNull()
    })
  })

  it("確かめずに呼んだログアウトは、サーバーに頼まずに止まる", async () => {
    await press("direct")
    await waitFor(() => expect(state.errors).toEqual(["ResetCopyLeftError"]))
    expect(state.signOut).not.toHaveBeenCalled()
    expect(await userDbExists(A)).toBe(true)
  })
})
