import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import { createGroupSchema, type CreateGroupInput } from "@/shared/schemas/group"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"

/** 応答を失った後の送り直しと、その間の状態の変化（#300 の 2.5） */
const USER = "11111111-1111-4111-8111-111111111111"

const h = vi.hoisted(() => ({ create: vi.fn(), key: null as unknown, keyring: undefined as unknown }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: USER } }) }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ groupKeyring: h.keyring, sync: async () => {} }) }))
vi.mock("@/modules/e2ee/infrastructure/deviceKeys", () => ({ deviceKeys: { currentKey: () => h.key } }))
vi.mock("@/infrastructure/trpc/client", () => {
  const utils = { client: { identity: { createGroup: { mutate: h.create } } } }
  return { trpc: { useUtils: () => utils } }
})

import { useCreateGroup } from "../useCreateGroup"

let device: TestDevice

const refusal = (message: string) => Object.assign(new Error(message), { data: { code: "PRECONDITION_FAILED" } })
const createHook = () => renderHook(() => useCreateGroup()).result.current
const sent = (call: number) => h.create.mock.calls[call][0] as CreateGroupInput

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  h.keyring = { openOwnIdentity: vi.fn(async () => device.identity), refresh: vi.fn(async () => {}) }
  h.key = { version: 1, key: device.dataKey } satisfies ValueKey
  h.create.mockReset().mockResolvedValue({})
})

describe("useCreateGroup への、失敗の重なり", () => {
  it("応答を失った後に鍵が閉じても、同じ名前の送り直しは暗号化した同じ入力で、平文に落とさない", async () => {
    h.create.mockRejectedValueOnce(new Error("Failed to fetch"))
    const create = createHook()
    await expect(create("家族")).rejects.toThrow()
    h.key = null
    await create("家族")
    expect(sent(1)).toEqual(sent(0))
  })

  it("応答を失った後の送り直しが回数の上限で断られても、入力は捨てない", async () => {
    h.create
      .mockRejectedValueOnce(new Error("Failed to fetch"))
      .mockRejectedValueOnce(Object.assign(new Error("Too many requests"), { data: { code: "TOO_MANY_REQUESTS" } }))
    const create = createHook()
    await expect(create("家族")).rejects.toThrow()
    await expect(create("家族")).rejects.toThrow()
    await create("家族")
    expect(sent(2)).toEqual(sent(0))
  })

  it("応答を失った後の送り直しが移行の途中で断られたら、同期してから作り直した入力を送る", async () => {
    h.create.mockRejectedValueOnce(new Error("Failed to fetch")).mockRejectedValueOnce(refusal(E2EE_ERRORS.groupNotReady))
    const create = createHook()
    await expect(create("家族")).rejects.toThrow()
    await create("家族")
    expect(h.create).toHaveBeenCalledTimes(3)
    expect(sent(1)).toEqual(sent(0))
    expect(sent(2).encryption.groupId).not.toBe(sent(0).encryption.groupId)
  })

  it("移行を待った後のやり直しで応答を失っても、次は同じ入力を送る（グループを 2 つ作らない）", async () => {
    h.create.mockRejectedValueOnce(refusal(E2EE_ERRORS.groupNotReady)).mockRejectedValueOnce(new Error("Failed to fetch"))
    const create = createHook()
    await expect(create("家族")).rejects.toThrow("Failed to fetch")
    await create("家族")
    expect(h.create).toHaveBeenCalledTimes(3)
    expect(sent(2)).toEqual(sent(1))
  })

  it("応答を失った後に名前を変えたら、別のグループとして作る", async () => {
    h.create.mockRejectedValueOnce(new Error("Failed to fetch"))
    const create = createHook()
    await expect(create("家族")).rejects.toThrow()
    await create("実家")
    expect(sent(1).encryption!.groupId).not.toBe(sent(0).encryption!.groupId)
    expect(createGroupSchema.safeParse(sent(1)).success).toBe(true)
  })

  it("失敗のエラーに、証しや鍵の値を足さない", async () => {
    const failure = new Error("Failed to fetch")
    h.create.mockRejectedValueOnce(failure)
    await expect(createHook()("家族")).rejects.toBe(failure)
    expect(failure.message).toBe("Failed to fetch")
  })
})
