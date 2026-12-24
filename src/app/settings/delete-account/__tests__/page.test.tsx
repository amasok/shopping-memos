import { afterEach, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { useState, type ReactNode } from "react"

const h = vi.hoisted(() => ({
  auth: { user: null, isLoading: true } as { user: { id: string } | null; isLoading: boolean },
  replace: vi.fn(),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => h.auth }))
vi.mock("next/navigation", () => {
  const router = { replace: h.replace }
  return { useRouter: () => router }
})
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: ({ title }: { title: string }) => <h1>{title}</h1> }))
vi.mock("@/components/features/account/DeleteAccountForm", () => ({
  DeleteAccountForm: function Form({ userId }: { userId: string }) {
    const [first] = useState(userId)
    return <p>{`フォーム ${userId} 最初は ${first}`}</p>
  },
}))

import DeleteAccountPage from "../page"

afterEach(cleanup)

it("ログインを確かめるまで待ち、ログインしていなければ設定画面に戻す（#360）", () => {
  const { rerender } = render(<DeleteAccountPage />)
  expect(h.replace).not.toHaveBeenCalled()
  h.auth = { user: null, isLoading: false }
  rerender(<DeleteAccountPage />)
  expect(h.replace).toHaveBeenCalledWith("/settings")
  expect(screen.queryByText(/フォーム/)).toBeNull()
})

it("利用者が替わったら、前の人の入力を引き継がずにフォームを作り直す", () => {
  h.auth = { user: { id: "u1" }, isLoading: false }
  const { rerender } = render(<DeleteAccountPage />)
  h.auth = { user: { id: "u2" }, isLoading: false }
  rerender(<DeleteAccountPage />)
  expect(screen.getByText("フォーム u2 最初は u2")).toBeInTheDocument()
})
