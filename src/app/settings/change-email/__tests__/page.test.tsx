import { afterEach, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { useState, type ReactNode } from "react"

const h = vi.hoisted(() => ({
  auth: { user: null, isLoading: true } as { user: { id: string; email: string } | null; isLoading: boolean },
  replace: vi.fn(),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => h.auth }))
vi.mock("next/navigation", () => {
  const router = { replace: h.replace }
  return { useRouter: () => router }
})
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: ({ title }: { title: string }) => <h1>{title}</h1> }))
vi.mock("@/components/features/account/ChangeEmailForm", () => ({
  ChangeEmailForm: function Form({ userId, currentEmail }: { userId: string; currentEmail: string }) {
    const [first] = useState(userId)
    return <p>{`フォーム ${userId} ${currentEmail} 最初は ${first}`}</p>
  },
}))

import ChangeEmailPage from "../page"

afterEach(cleanup)

it("ログインを確かめるまで待ち、ログインしていなければ設定画面に戻す（#462）", () => {
  const { rerender } = render(<ChangeEmailPage />)
  expect(h.replace).not.toHaveBeenCalled()
  h.auth = { user: null, isLoading: false }
  rerender(<ChangeEmailPage />)
  expect(h.replace).toHaveBeenCalledWith("/settings")
  expect(screen.queryByText(/フォーム/)).toBeNull()
})

it("利用者が替わったら作り直し、同じ人のアドレスが変わっただけなら作り直さない", () => {
  h.auth = { user: { id: "u1", email: "a@example.com" }, isLoading: false }
  const { rerender } = render(<ChangeEmailPage />)
  h.auth = { user: { id: "u1", email: "b@example.com" }, isLoading: false }
  rerender(<ChangeEmailPage />)
  expect(screen.getByText("フォーム u1 b@example.com 最初は u1")).toBeInTheDocument()
  h.auth = { user: { id: "u2", email: "c@example.com" }, isLoading: false }
  rerender(<ChangeEmailPage />)
  expect(screen.getByText("フォーム u2 c@example.com 最初は u2")).toBeInTheDocument()
})
