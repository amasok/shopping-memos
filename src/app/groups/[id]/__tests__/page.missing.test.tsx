import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** 開けないグループの詳細の画面（#388）。ゲストにはログインの案内、所属していなければ「見つかりません」 */
const h = vi.hoisted(() => ({
  user: null as null | { id: string },
  isAuthLoading: false,
  isGroupLoading: false,
  login: vi.fn(async () => {}),
}))
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "g1" }), useRouter: () => ({ push: vi.fn() }) }))
vi.mock("@/hooks/useOnlineOnly", () => ({ useOnlineOnly: () => ({ disabled: false, hint: null }) }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: ({ title }: { title: string }) => <h1>{title}</h1> }))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: h.user, isLoading: h.isAuthLoading, login: h.login }),
}))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: vi.fn(), showToast: vi.fn() }) }))
vi.mock("@/hooks/data", () => ({ useGroup: () => ({ group: null, members: [], isLoading: h.isGroupLoading }) }))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = { useMutation: () => ({ mutateAsync: vi.fn() }) }
  return {
    trpc: {
      identity: {
        updateGroup: mutation,
        regenerateInviteCode: mutation,
        setInviteEnabled: mutation,
        deleteGroup: mutation,
        removeMember: mutation,
      },
    },
  }
})

import GroupDetailPage from "../page"

beforeEach(() => {
  h.user = null
  h.isAuthLoading = false
  h.isGroupLoading = false
  h.login.mockClear()
})
afterEach(cleanup)

describe("開けないグループの詳細の画面", () => {
  it("ゲストにはログインの案内を出し、グループがあるかどうかは言わない", () => {
    render(<GroupDetailPage />)
    expect(screen.queryByText("グループが見つかりません")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "ログイン" }))
    expect(h.login).toHaveBeenCalledTimes(1)
  })

  it("ログインを確かめている間は、案内も「見つかりません」も出さない", () => {
    h.isAuthLoading = true
    h.isGroupLoading = true
    render(<GroupDetailPage />)
    expect(screen.getByRole("status", { name: "読み込み中" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "ログイン" })).toBeNull()
    expect(screen.queryByText("グループが見つかりません")).toBeNull()
  })

  it("ログイン中で、開けるグループがなければ「グループが見つかりません」", () => {
    h.user = { id: "user-1" }
    render(<GroupDetailPage />)
    expect(screen.getByText("グループが見つかりません")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "ログイン" })).toBeNull()
  })
})
