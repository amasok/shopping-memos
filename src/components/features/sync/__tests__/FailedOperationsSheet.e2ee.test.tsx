import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import { generateDataKey, importAesKey, type ValueKey } from "@/modules/e2ee/domain/crypto"

/** 送信できなかった変更の一覧は、個人の鍵が開閉すると名前を読み直す（#299 の 3.4） */
const engine = {
  listFailed: vi.fn(async (key: ValueKey | null) => [
    { opId: "op-1", label: key ? "牛乳 を追加" : "（読めない値） を追加", reason: "権限がありません" },
  ]),
  getState: () => ({ failedCount: 1 }),
}
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ engine, failedCount: 1, discardFailed: vi.fn() }) }))

import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { FailedOperationsSheet } from "../FailedOperationsSheet"

afterEach(() => {
  cleanup()
  keyVault.clear()
})

describe("FailedOperationsSheet と個人の鍵", () => {
  it("24 時間の期限が切れた鍵では解かない", async () => {
    const dataKey = await importAesKey(generateDataKey())
    const lastUsedAt = Date.now() - 24 * 60 * 60 * 1000 - 60 * 1000
    keyVault.setOpen({ userId: "u1", generation: 2, method: "prf", dataKey, lastUsedAt }, keyVault.epoch("u1"))
    render(<FailedOperationsSheet isOpen onClose={vi.fn()} />)
    expect(await screen.findByText("（読めない値） を追加")).toBeInTheDocument()
    expect(engine.listFailed).toHaveBeenLastCalledWith(null)
  })

  it("シートを開いたまま鍵が開くと名前が読めるようになり、閉じると読めない値に戻る", async () => {
    render(<FailedOperationsSheet isOpen onClose={vi.fn()} />)
    expect(await screen.findByText("（読めない値） を追加")).toBeInTheDocument()

    const dataKey = await importAesKey(generateDataKey())
    const open = { userId: "u1", generation: 2, method: "prf" as const, dataKey, lastUsedAt: Date.now() }
    act(() => keyVault.setOpen(open, keyVault.epoch("u1")))
    expect(await screen.findByText("牛乳 を追加")).toBeInTheDocument()
    expect(engine.listFailed).toHaveBeenLastCalledWith({ version: 2, key: dataKey })

    act(() => keyVault.clear())
    expect(await screen.findByText("（読めない値） を追加")).toBeInTheDocument()
  })
})
