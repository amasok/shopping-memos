import { describe, expect, it, vi } from "vitest"
import { renderHook } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

const e2ee = vi.hoisted(() => ({
  startEncryption: { mutate: vi.fn(async () => ({})) },
  pendingRows: { query: vi.fn(async () => ({ rows: [] })) },
  reencrypt: { mutate: vi.fn(async () => ({ updated: 0, skipped: 0 })) },
  completeMigration: { mutate: vi.fn(async () => ({})) },
  getKeySet: { query: vi.fn(async () => null) },
  requestReset: { mutate: vi.fn(async () => ({})) },
  executeReset: { mutate: vi.fn(async () => ({ generation: 2 })) },
  setup: { mutate: vi.fn(async () => ({ generation: 1 })) },
  addWrap: { mutate: vi.fn(async () => {}) },
  deleteWrap: { mutate: vi.fn(async () => {}) },
  replaceRecovery: { mutate: vi.fn(async () => {}) },
  cancelReset: { mutate: vi.fn(async () => {}) },
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const utils = { client: { e2ee } }
  return { trpc: { useUtils: () => utils } }
})

import { useE2eeApi } from "../useE2eeApi"

describe("useE2eeApi", () => {
  it("暗号化の開始と移行の呼び出しに、この画面の利用者の ID を付ける（別の利用者の行を今の鍵で書き換えないため）", async () => {
    const client = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useE2eeApi("user-1"), { wrapper })
    await result.current.startEncryption()
    await result.current.pendingRows({ limit: 100 })
    await result.current.reencrypt({ rows: [] })
    await result.current.completeMigration()
    expect(e2ee.startEncryption.mutate).toHaveBeenCalledWith({ expectedUserId: "user-1" })
    expect(e2ee.pendingRows.query).toHaveBeenCalledWith({ limit: 100, expectedUserId: "user-1" })
    expect(e2ee.reencrypt.mutate).toHaveBeenCalledWith({ rows: [], expectedUserId: "user-1" })
    expect(e2ee.completeMigration.mutate).toHaveBeenCalledWith({ expectedUserId: "user-1" })
  })

  it("鍵の組の読み込みと作り直しにも、この画面の利用者の ID を付ける（別の利用者のデータを消さないため）", async () => {
    const client = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useE2eeApi("user-1"), { wrapper })
    await result.current.getKeySet()
    await result.current.requestReset({ confirmation: "削除" })
    await result.current.executeReset()
    expect(e2ee.getKeySet.query).toHaveBeenCalledWith({ expectedUserId: "user-1" })
    expect(e2ee.requestReset.mutate).toHaveBeenCalledWith({ confirmation: "削除", expectedUserId: "user-1" })
    expect(e2ee.executeReset.mutate).toHaveBeenCalledWith({ expectedUserId: "user-1" })
  })

  it("鍵の準備・包みの変更・申し込みの取り消しにも、この画面の利用者の ID を付ける", async () => {
    const client = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useE2eeApi("user-1"), { wrapper })
    const api = result.current
    const expectedUserId = "user-1"
    const setup = { generation: 1, authKeyHash: "h", recoveryWrap: "r", accountWrap: "a", passkeyWraps: [] }
    await api.setup(setup)
    await api.addWrap({ authKey: "k", credentialId: "c", wrapped: "w" })
    await api.deleteWrap({ authKey: "k", wrapId: "id" })
    await api.replaceRecovery({ authKey: "k", wrapped: "w" })
    await api.cancelReset({ authKey: "k" })
    expect(e2ee.setup.mutate).toHaveBeenCalledWith({ ...setup, expectedUserId })
    expect(e2ee.addWrap.mutate).toHaveBeenCalledWith({ authKey: "k", credentialId: "c", wrapped: "w", expectedUserId })
    expect(e2ee.deleteWrap.mutate).toHaveBeenCalledWith({ authKey: "k", wrapId: "id", expectedUserId })
    expect(e2ee.replaceRecovery.mutate).toHaveBeenCalledWith({ authKey: "k", wrapped: "w", expectedUserId })
    expect(e2ee.cancelReset.mutate).toHaveBeenCalledWith({ authKey: "k", expectedUserId })
  })
})
