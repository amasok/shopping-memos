import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createItem } from "@/infrastructure/local/catalogRepository"
import { createClock } from "@/infrastructure/local/clock"
import type { LocalStore } from "@/infrastructure/local/repository"
import { ShoppingMemosDB } from "@/lib/db"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import { flushPromises } from "@/test/settle"
import { newValueKey } from "@/test/valueKey"
import { queryItems } from "../catalogQueries"
import { useStoreQuery } from "../useStoreQuery"

/** 鍵の開閉と画面の読み込み（#299 の段階 4） */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "22222222-2222-4222-8222-222222222222"
let db: ShoppingMemosDB
let key: ValueKey
let store: LocalStore

const open = () =>
  keyVault.setOpen(
    { userId: USER, generation: 1, method: "prf", dataKey: key.key, lastUsedAt: Date.now() },
    keyVault.epoch(USER)
  )

beforeEach(async () => {
  db = new ShoppingMemosDB(`store-query-${crypto.randomUUID()}`)
  key = await newValueKey()
  store = {
    db,
    clock: createClock(0),
    queue: true,
    sealingKey: () => key,
    openKey: () => (keyVault.getSnapshot().open ? key : null),
  }
})
afterEach(async () => {
  act(() => keyVault.clear())
  await db.delete()
})

describe("端末の DB を見張って読む", () => {
  it("鍵が閉じている間は読み込み中のまま（e1 を出さない）、開くと読み、閉じると消える", async () => {
    await createItem(store, { name: "牛乳", quantity: 1, tagIds: [] })
    const reads: Promise<unknown>[] = []
    const { result } = renderHook(() =>
      useStoreQuery(
        store,
        async (s) => {
          const read = queryItems(s, { groupId: undefined })
          reads.push(read)
          return (await read).map((item) => item.name)
        },
        []
      )
    )
    // 鍵がなくて読めずに終わり、画面に反映されるところまで待つ
    await waitFor(() => expect(reads).toHaveLength(1))
    await expect(reads[0]).rejects.toBeInstanceOf(KeyClosedError)
    await act(flushPromises)
    expect(result.current).toBeUndefined()
    act(open)
    await waitFor(() => expect(result.current).toEqual(["牛乳"]))
    act(() => keyVault.close())
    await waitFor(() => expect(result.current).toBeUndefined())
  })

  it("グループの商品は、鍵が閉じていても読める", async () => {
    await createItem(store, { name: "みんなの卵", quantity: 1, tagIds: [], groupId: GROUP })
    const { result } = renderHook(() =>
      useStoreQuery(store, async (s) => (await queryItems(s, { groupId: GROUP })).map((item) => item.name), [])
    )
    await waitFor(() => expect(result.current).toEqual(["みんなの卵"]))
  })
})
