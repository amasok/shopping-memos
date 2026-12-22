import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { readResetCopyView, saveResetCopy } from "@/infrastructure/sync/resetCopy"
import { deleteUserDb, getUserDb } from "@/lib/db/userDb"
import { newValueKey } from "@/test/valueKey"

/** 作り直しの待ちの写しがある端末の、すべての端末からのログアウト（#299） */
const A = "user-a"
const state = vi.hoisted(() => ({
  revoke: vi.fn(async (): Promise<unknown> => undefined),
  errors: [] as string[],
}))
const session = { data: { user: { id: A, name: "A", email: "a@example.com" } }, isPending: false, error: null }
vi.mock("@/infrastructure/auth/client", () => ({
  authClient: { useSession: () => ({ ...session, refetch: async () => {} }), signOut: vi.fn(), revokeSessions: state.revoke },
}))
vi.mock("@/lib/db/guestData", () => ({ ensureGuestDataMigrated: async () => true, clearLoginScopedState: () => {} }))

import { userDbExists } from "@/lib/auth/deviceCleanup"
import { AuthProvider, useAuth } from "../AuthContext"

function Probe() {
  const { logoutAllDevices } = useAuth()
  const run = (confirmed: boolean) =>
    logoutAllDevices({ discard: true, discardResetCopy: confirmed }).catch((error: Error) =>
      state.errors.push(error.name)
    )
  return (
    <>
      <button onClick={() => void run(false)}>unconfirmed</button>
      <button onClick={() => void run(true)}>confirmed</button>
    </>
  )
}
const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole("button", { name })))

beforeEach(async () => {
  localStorage.clear()
  state.revoke.mockReset()
  state.errors.length = 0
  vi.stubGlobal("caches", { delete: vi.fn(async () => true) })
  Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, assign: vi.fn() } })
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

describe("作り直しの待ちの写しがある端末の、すべての端末からのログアウト", () => {
  it("確かめずに呼ぶと、変更を破棄する指定があってもサーバーに頼まずに止まる", async () => {
    await press("unconfirmed")
    await waitFor(() => expect(state.errors).toEqual(["ResetCopyLeftError"]))
    expect(state.revoke).not.toHaveBeenCalled()
    expect(await readResetCopyView(A)).not.toBeNull()
  })

  it("確かめた後でも、サーバーのログアウトが失敗（429）したら写しを消さない", async () => {
    state.revoke.mockResolvedValue({ error: { status: 429 } })
    await press("confirmed")
    await waitFor(() => expect(state.errors).toEqual(["Error"]))
    expect(await readResetCopyView(A)).not.toBeNull()
    expect(await userDbExists(A)).toBe(true)
  })
})
