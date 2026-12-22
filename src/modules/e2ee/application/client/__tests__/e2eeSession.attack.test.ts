// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { E2EE_ERRORS, E2EE_MIGRATION_BATCH } from "@/shared/schemas/e2ee"
import { createE2eeSession, MigrationStalledError } from "../e2eeSession"
import { openRecord } from "../recordCipher"
import { createFakeKeys, createFakeServer, type ServerRow } from "./fakeE2eeServer"

/** 移行を壊しにいく（通信の失敗・複数の端末・世代の変化・解けない暗号文）。#299 の 3.6 */
const USER = "11111111-1111-4111-8111-111111111111"
const rowsOf = (count: number): ServerRow[] =>
  Array.from({ length: count }, (_, i) => ({ table: "items", id: `r${i}`, updatedAt: "t0", values: { name: `商品${i}` } }))

let device: Awaited<ReturnType<typeof createFakeKeys>>
beforeEach(async () => {
  device = await createFakeKeys()
})
afterEach(() => vi.restoreAllMocks())

const sessionOf = (server: ReturnType<typeof createFakeServer>) =>
  createE2eeSession({ userId: USER, api: server.api, keys: device.keys })

async function expectIntact(server: ReturnType<typeof createFakeServer>, count: number) {
  expect(server.state.rows).toHaveLength(count)
  for (const [i, row] of server.state.rows.entries()) {
    expect(row.values.name).toMatch(/^e1\.p1\./)
    expect(await openRecord(device.state.key!, row.table, row.id, row.values, true)).toEqual({ name: `商品${i}` })
  }
}

describe("解いて元の値と一致しなければ送らない", () => {
  it("暗号文が解けないときは、reencrypt も completeMigration も呼ばず、サーバーの行は元のまま", async () => {
    const server = createFakeServer(rowsOf(3))
    const session = sessionOf(server)
    await session.begin()
    vi.spyOn(crypto.subtle, "decrypt").mockRejectedValue(new Error("broken"))
    await expect(session.migrate(() => false)).rejects.toBeInstanceOf(MigrationStalledError)
    expect(server.api.reencrypt).not.toHaveBeenCalled()
    expect(server.api.completeMigration).not.toHaveBeenCalled()
    expect(server.state.rows.map((r) => r.values.name)).toEqual(["商品0", "商品1", "商品2"])
  })

  it("解けた値が元と違うときも、送らない", async () => {
    const server = createFakeServer(rowsOf(1))
    const session = sessionOf(server)
    await session.begin()
    vi.spyOn(crypto.subtle, "decrypt").mockResolvedValue(new TextEncoder().encode("別の値").buffer as ArrayBuffer)
    await expect(session.migrate(() => false)).rejects.toBeInstanceOf(MigrationStalledError)
    expect(server.api.reencrypt).not.toHaveBeenCalled()
  })

  it("先頭の BOM・サロゲートペア・改行・e1 に似た古い名前も、そのまま移行できる", async () => {
    const names = ["﻿牛乳", "🥛👨‍👩‍👧", "e1.メモ", "  前後に空白  "]
    const server = createFakeServer(names.map((name, i) => ({ table: "items", id: `r${i}`, updatedAt: "t0", values: { name } })))
    const session = sessionOf(server)
    await session.begin()
    expect(await session.migrate(() => false)).toBe("done")
    for (const [i, row] of server.state.rows.entries()) {
      expect(await openRecord(device.state.key!, "items", row.id, row.values, true)).toEqual({ name: names[i] })
    }
  })
})

describe("通信が切れる", () => {
  const COUNT = E2EE_MIGRATION_BATCH + 3

  it.each(["pendingRows", "reencrypt", "completeMigration"] as const)(
    "%s がサーバーに届く前に失敗しても、次の呼び出しで最後まで移行し、値は変わらない",
    async (method) => {
      const server = createFakeServer(rowsOf(COUNT))
      const session = sessionOf(server)
      await session.begin()
      server.api[method].mockRejectedValueOnce(new TypeError("Failed to fetch"))
      await expect(session.migrate(() => false)).rejects.toThrow("Failed to fetch")
      expect(session.isMigrated()).toBe(false)
      expect(await session.migrate(() => false)).toBe("done")
      await expectIntact(server, COUNT)
    }
  )

  it.each(["reencrypt", "completeMigration"] as const)(
    "%s はサーバーに届いて応答だけ失われても、続きから終わる",
    async (method) => {
      const server = createFakeServer(rowsOf(COUNT))
      const session = sessionOf(server)
      await session.begin()
      const real = server.api[method].getMockImplementation() as (input?: unknown) => Promise<unknown>
      ;(server.api[method] as ReturnType<typeof vi.fn>).mockImplementationOnce(async (input: unknown) => {
        await real(input)
        throw new TypeError("Failed to fetch")
      })
      await expect(session.migrate(() => false)).rejects.toThrow("Failed to fetch")
      expect(await session.migrate(() => false)).toBe("done")
      await expectIntact(server, COUNT)
      expect(server.state.keySet!.migratedAt).not.toBeNull()
    }
  )
})

describe("複数の端末・世代の変化", () => {
  // 負けた側は「進まない」で打ち切られることがある（同期の再試行でやり直す）。値が壊れないことを見る
  it("2 つの端末が同じ行を同時に移行しても、やり直せば両方終わり、値は変わらない", async () => {
    const server = createFakeServer(rowsOf(E2EE_MIGRATION_BATCH * 2 + 1))
    const first = sessionOf(server)
    const second = sessionOf(server)
    await first.begin()
    await second.begin()
    const results = await Promise.allSettled([first.migrate(() => false), second.migrate(() => false)])
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason).toBeInstanceOf(MigrationStalledError)
    }
    await expect(first.migrate(() => false)).resolves.toBe("done")
    await expect(second.migrate(() => false)).resolves.toBe("done")
    await expectIntact(server, E2EE_MIGRATION_BATCH * 2 + 1)
  })

  it("移行の途中でほかの端末が鍵を作り直して断られたら、そこで失敗し、残りの行を古い鍵で書かない", async () => {
    const server = createFakeServer(rowsOf(3))
    const session = sessionOf(server)
    await session.begin()
    server.api.reencrypt.mockImplementation(async () => {
      server.state.keySet!.generation = 2
      throw new Error(E2EE_ERRORS.keyOutdated)
    })
    await expect(session.migrate(() => false)).rejects.toThrow(E2EE_ERRORS.keyOutdated)
    expect(server.api.reencrypt).toHaveBeenCalledTimes(1)
    expect(server.state.rows.map((r) => r.values.name)).toEqual(["商品0", "商品1", "商品2"])
    // 次に世代の違いを確かめたら、鍵を捨てる
    expect(await session.recheck()).toBe(false)
    expect(device.state.key).toBeNull()
  })

  it("平文の行を受け取る間に同期を止めたら、送らない", async () => {
    const server = createFakeServer(rowsOf(1))
    const session = sessionOf(server)
    await session.begin()
    let stopped = false
    const real = server.api.pendingRows.getMockImplementation()!
    server.api.pendingRows.mockImplementationOnce(async (input) => {
      stopped = true
      return real(input)
    })
    expect(await session.migrate(() => stopped)).toBe("paused")
    expect(server.api.reencrypt).not.toHaveBeenCalled()
  })

  it("暗号化している間に鍵が閉じても、そのまとまりを送った後は止まる", async () => {
    const server = createFakeServer(rowsOf(E2EE_MIGRATION_BATCH + 1))
    const session = sessionOf(server)
    await session.begin()
    const real = server.api.reencrypt.getMockImplementation()!
    server.api.reencrypt.mockImplementationOnce(async (input) => {
      device.state.key = null
      return real(input)
    })
    expect(await session.migrate(() => false)).toBe("paused")
    expect(server.api.pendingRows).toHaveBeenCalledTimes(1)
    expect(server.api.completeMigration).not.toHaveBeenCalled()
  })
})
