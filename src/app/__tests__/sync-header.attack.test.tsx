import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * ホームとリストの一覧のページのヘッダーに、同期の状態と更新が出る（#62 O9 の sync「同期の状態の表示」「手動の更新」）。
 * 読み込み中の描画でも出ること。Header は rightAction だけを描く
 */
const h = vi.hoisted(() => ({ isLoading: false, user: null as null | { id: string } }))

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({
  Header: ({ title, rightAction }: { title: string; rightAction?: ReactNode }) => (
    <header data-testid="header" aria-label={title}>
      {rightAction}
    </header>
  ),
}))
vi.mock("@/components/features/auth/LoginPromotionBanner", () => ({ LoginPromotionBanner: () => null }))
vi.mock("@/components/features/items/ItemForm", () => ({ ItemForm: () => null }))
vi.mock("@/components/features/groups/GroupSelector", () => ({ GroupSelector: () => null }))
vi.mock("@/hooks/useOnlineOnly", () => ({ useOnlineOnly: () => ({ disabled: false, hint: null }) }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: h.user, status: "authenticated" }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined, setSelectedGroupId: vi.fn() }) }))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: vi.fn(), showToast: vi.fn() }) }))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({
    pendingCount: 3,
    failedCount: 0,
    isSyncing: false,
    lastSyncAt: null,
    sync: vi.fn(),
    discardFailed: vi.fn(),
    engine: { getState: () => ({ lastSyncAt: null }), listFailed: async () => [] },
  }),
}))
vi.mock("@/hooks/useConnectivity", () => ({ useConnectivity: () => ({ isOffline: false, isLocalMode: true }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useItems: () => ({ items: [], isLoading: h.isLoading }),
  useTags: () => ({ tags: [], isLoading: false }),
  useListsWithItems: () => ({ lists: [], listItems: [], isLoading: h.isLoading }),
  useBulkItemActions: () => ({ deleteItems: vi.fn(), addTags: vi.fn(), moveItems: vi.fn(), addToList: vi.fn(), canMove: false, isRunning: false }),
  useTagMutations: () => ({ createTag: vi.fn() }),
}))

import HomePage from "../page"
import ListsPage from "../lists/page"

afterEach(() => {
  cleanup()
  h.isLoading = false
})

describe.each([
  ["ホーム", HomePage, "買いたいもの"],
  ["リストの一覧", ListsPage, "買い物リスト"],
])("%s のヘッダー", (_name, Page, title) => {
  it("同期の状態（未同期 3）と更新のボタンが、ヘッダーの右に出る", () => {
    render(<Page />)
    const header = screen.getByLabelText(title)
    expect(header).toHaveTextContent("未同期 3")
    expect(header.querySelector('[aria-label="最新の状態にする"]')).not.toBeNull()
  })

  it("読み込み中の表示でも、同期の状態と更新が出る", () => {
    h.isLoading = true
    render(<Page />)
    const header = screen.getByLabelText(title)
    expect(header).toHaveTextContent("未同期 3")
    expect(header.querySelector('[aria-label="最新の状態にする"]')).not.toBeNull()
  })
})
