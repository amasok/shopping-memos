import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { click, confirmRecoveryKey, polyfillDialog, server, USER } from "./fakeE2ee"

/** 鍵の組の読み込み（useE2eeApi.ts は本物。tRPC のクライアントだけを差し替える） */
const state = vi.hoisted(() => ({ auth: {} as Record<string, unknown> }))
vi.mock("@/infrastructure/trpc/client", async () => {
  const { server: fake } = await import("./fakeE2ee")
  const client = {
    e2ee: {
      getKeySet: { query: () => fake.api.getKeySet() },
      setup: { mutate: (input: never) => fake.api.setup(input) },
    },
  }
  return { trpc: { useUtils: () => ({ client }) } }
})
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => state.auth }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: true, error: null }) }))
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ replace: vi.fn() }) }))
vi.mock("@/hooks/useOnlineOnly", () => ({ useOnlineOnly: () => ({ disabled: false, hint: null }) }))
vi.mock("@/infrastructure/auth/client", () => ({ authClient: { useListPasskeys: () => ({ data: [] }) } }))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => true }))
vi.mock("@/modules/e2ee/infrastructure/webauthnPrf", () => ({ evaluatePrf: vi.fn() }))

import { EncryptionSection } from "@/components/features/settings/EncryptionSection"
import { EncryptionGate } from "../EncryptionGate"

const signIn = (id: string) => {
  state.auth = { user: { id, name: "太郎" }, status: "authenticated", sessionCreatedAt: new Date() }
}
let queryClient: QueryClient

beforeAll(polyfillDialog)
beforeEach(() => {
  server.reset()
  sessionStorage.clear()
  localStorage.clear()
  // TRPCProvider と同じ staleTime
  queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 5 * 60 * 1000, retry: false } } })
})
afterEach(cleanup)

describe("鍵の組の読み込み", () => {
  it("setup の通信が切れ、読み直しも失敗しても、「控えを捨てずにもう一度送る」画面が残る", async () => {
    signIn(USER)
    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <EncryptionSection />
        </QueryClientProvider>
      )
    })
    await click("encryption-setup")
    await click("key-setup-start")
    server.api.setup.mockImplementationOnce(async () => {
      server.api.getKeySet.mockRejectedValue(new TypeError("Failed to fetch"))
      throw new TypeError("Failed to fetch")
    })
    await confirmRecoveryKey()
    await waitFor(() => expect(queryClient.getQueryState(["e2ee", "keySet", USER])?.status).toBe("error"))
    expect(screen.getByTestId("key-setup-retry-send")).toBeInTheDocument()
  })

  it("読み込み直さずに利用者が替わっても、前の利用者の鍵の組を使わない", async () => {
    await server.prepare()
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <EncryptionGate />
      </QueryClientProvider>
    )
    signIn(USER)
    let view!: ReturnType<typeof render>
    await act(async () => void (view = render(tree())))
    await screen.findByTestId("key-unlock")
    // 次の利用者には鍵がない
    server.reset()
    signIn("22222222-2222-4222-8222-222222222222")
    await act(async () => view.rerender(tree()))
    await screen.findByTestId("key-setup")
    expect(screen.queryByTestId("key-unlock")).toBeNull()
  })
})
