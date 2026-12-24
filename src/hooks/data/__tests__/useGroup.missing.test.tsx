import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

/** 開けないグループの詳細（#388）。ないグループと、所属していないグループを、同じ「ない」にする */
interface Query {
  data?: unknown[]
  isLoading: boolean
  isFetching: boolean
  error: unknown
}
const h = vi.hoisted(() => ({
  user: null as null | { id: string },
  isAuthLoading: false,
  isMergeCompleted: true,
  groups: {} as Query,
  members: {} as Query,
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: h.user, isLoading: h.isAuthLoading }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: h.isMergeCompleted }) }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ engine: null, sync: async () => {}, lastSyncAt: new Date() }) }))
vi.mock("@/lib/db/provider", () => ({ useDB: () => ({ isReady: true }) }))
// 暗号化した名前を解き終えない（解いている途中の描画を見る）
vi.mock("@/infrastructure/local/rowCipher", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  openGroupNames: () => new Promise(() => {}),
}))
vi.mock("@/infrastructure/trpc/client", () => ({
  trpc: {
    useUtils: () => ({}),
    identity: { getGroups: { useQuery: () => h.groups }, getGroupMembers: { useQuery: () => h.members } },
  },
}))

import { useGroup, useGroups } from "../useGroups"

const OWN = { id: "own", name: "家族" }
const loading: Query = { isLoading: true, isFetching: true, error: null }
const loaded = (data: unknown[]): Query => ({ data, isLoading: false, isFetching: false, error: null })
const open = (groupId: string) => {
  const { group, isLoading } = renderHook(() => useGroup({ groupId })).result.current
  return { id: group?.id ?? null, isLoading }
}

beforeEach(() => {
  h.user = { id: "user-1" }
  h.isAuthLoading = false
  h.isMergeCompleted = true
  h.groups = loaded([OWN])
  h.members = loaded([])
})

describe("開けないグループの詳細", () => {
  it("所属していないグループは、断られたメンバーの一覧のやり直しを待たずに、ないと返す", () => {
    h.members = loading
    expect(open("other")).toEqual({ id: null, isLoading: false })
  })

  it("所属しているグループは、メンバーの一覧が届くまで読み込み中にする", () => {
    h.members = loading
    expect(open("own")).toEqual({ id: "own", isLoading: true })
  })

  it("一覧を取り直している間は、前の一覧になくても、ないと決めない", () => {
    h.groups = { ...loaded([OWN]), isFetching: true }
    expect(open("joined")).toEqual({ id: null, isLoading: true })
    expect(open("own")).toEqual({ id: "own", isLoading: false })
  })

  it("ログインの確かめと、取り込みが終わるまでは、ないと決めない", () => {
    h.isMergeCompleted = false
    expect(open("own")).toEqual({ id: null, isLoading: true })
    h.user = null
    h.isAuthLoading = true
    expect(open("own")).toEqual({ id: null, isLoading: true })
  })

  it("暗号化したグループの名前を解いている間は、一覧にあるグループを、ないと決めない", () => {
    h.groups = loaded([{ id: "own", name: "e1.sealed" }])
    expect(open("own")).toEqual({ id: null, isLoading: true })
  })

  it("ログイン中でも、ログインを確かめている間は、ないと決めない", () => {
    h.isAuthLoading = true
    h.groups = { isLoading: false, isFetching: false, error: null }
    expect(open("own")).toEqual({ id: null, isLoading: true })
  })

  it("ゲストは、読み込み中のままにしない", () => {
    h.user = null
    h.isMergeCompleted = false
    expect(open("own")).toEqual({ id: null, isLoading: false })
  })
})

describe("取れていないグループの一覧", () => {
  const list = () => {
    const { groups, isLoading, isUnknown } = renderHook(() => useGroups()).result.current
    return { count: groups.length, isLoading, isUnknown }
  }
  beforeEach(() => {
    h.isMergeCompleted = false
  })

  it("オフラインで止まったか失敗して一覧を取れていなければ、グループがないのではなく、わからないと返す", () => {
    h.groups = { isLoading: false, isFetching: false, error: null }
    expect(list()).toEqual({ count: 0, isLoading: false, isUnknown: true })
    h.groups = { isLoading: false, isFetching: false, error: new Error("offline") }
    expect(list()).toEqual({ count: 0, isLoading: false, isUnknown: true })
  })

  it("取れた一覧が空なら、グループがないと返す", () => {
    h.groups = loaded([])
    expect(list()).toEqual({ count: 0, isLoading: false, isUnknown: false })
  })
})
