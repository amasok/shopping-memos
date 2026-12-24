import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { importGroupValueKey, openSelfWrap, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { createGroupSchema, type CreateGroupInput } from "@/shared/schemas/group"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { decryptValue } from "@/modules/e2ee/domain/crypto"

/** グループの作成（#300 の 2.5。design-migration.md の「新しいグループ」） */
const USER = "11111111-1111-4111-8111-111111111111"

const h = vi.hoisted(() => ({
  create: vi.fn(),
  key: null as unknown,
  keyring: undefined as unknown,
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: USER } }) }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ groupKeyring: h.keyring }) }))
vi.mock("@/modules/e2ee/infrastructure/deviceKeys", () => ({ deviceKeys: { currentKey: () => h.key } }))
vi.mock("@/infrastructure/trpc/client", () => {
  const utils = { client: { identity: { createGroup: { mutate: h.create } } } }
  return { trpc: { useUtils: () => utils } }
})

import { useCreateGroup } from "../useCreateGroup"

let device: TestDevice
let keyring: { openOwnIdentity: ReturnType<typeof vi.fn>; refresh: ReturnType<typeof vi.fn> }

const refusal = (message: string) => Object.assign(new Error(message), { data: { code: "PRECONDITION_FAILED" } })
const createHook = () => renderHook(() => useCreateGroup()).result.current
const sent = (call: number) => h.create.mock.calls[call][0] as CreateGroupInput

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  keyring = { openOwnIdentity: vi.fn(async () => device.identity), refresh: vi.fn(async () => {}) }
  h.keyring = keyring
  h.key = { version: 1, key: device.dataKey } satisfies ValueKey
  h.create.mockReset().mockResolvedValue({})
})

describe("useCreateGroup", () => {
  it("名前を新しい鍵で包んで送り、作れたら鍵を受け取る", async () => {
    await createHook()("家族")
    const input = sent(0)
    expect(createGroupSchema.safeParse(input).success).toBe(true)
    expect(JSON.stringify(input)).not.toContain("家族")
    const { groupId, keyId, self } = input.encryption!
    const key = await openSelfWrap(device.dataKey, USER, { groupId, keyId, version: 1 }, self.selfWrapped)
    const cell = { table: "groups", column: "name", rowId: groupId } as const
    expect(await decryptValue(await importGroupValueKey(key), cell, input.name)).toBe("家族")
    expect(keyring.refresh).toHaveBeenCalledWith([groupId])
  })

  it.each([E2EE_ERRORS.groupEncryptionOff, E2EE_ERRORS.groupNotReady, E2EE_ERRORS.identityMissing])(
    "%s なら、今までどおり平文のグループを作る",
    async (code) => {
      h.create.mockRejectedValueOnce(refusal(code))
      await createHook()("家族")
      expect(sent(1)).toEqual({ name: "家族" })
      expect(keyring.refresh).not.toHaveBeenCalled()
    }
  )

  it.each([
    ["鍵が閉じている", () => void (h.key = null)],
    ["公開鍵の登録がまだ", () => void keyring.openOwnIdentity.mockResolvedValue(null)],
    ["同期の前", () => void (h.keyring = undefined)],
  ])("%s なら、平文のグループを作る", async (_, arrange) => {
    arrange()
    await createHook()("家族")
    expect(h.create.mock.calls).toEqual([[{ name: "家族" }]])
  })

  it("応答が届かなければ平文に落とさず、同じ名前の送り直しは同じ入力を送る（グループを 2 つ作らない）", async () => {
    h.create.mockRejectedValueOnce(new Error("Failed to fetch"))
    const create = createHook()
    await expect(create("家族")).rejects.toThrow("Failed to fetch")
    await create("家族")
    expect(h.create).toHaveBeenCalledTimes(2)
    expect(sent(1)).toEqual(sent(0))
    await create("家族")
    expect(sent(2).encryption!.groupId).not.toBe(sent(0).encryption!.groupId)
  })

  it("サーバーが断った入力は送り直さず、作り直す", async () => {
    h.create.mockRejectedValueOnce(refusal(E2EE_ERRORS.identityChanged))
    const create = createHook()
    await expect(create("家族")).rejects.toThrow()
    await create("家族")
    expect(sent(1).encryption!.groupId).not.toBe(sent(0).encryption!.groupId)
  })

  it("51 文字以上の名前は、暗号文でも平文でも送らずに断る", async () => {
    await expect(createHook()("a".repeat(51))).rejects.toThrow("50文字以内")
    expect(h.create).not.toHaveBeenCalled()
  })

  it("応答を失った後に個人の鍵を作り直したら、前の鍵の入力は使わない", async () => {
    h.create.mockRejectedValueOnce(new Error("Failed to fetch"))
    const create = createHook()
    await expect(create("家族")).rejects.toThrow()
    device = await createDeviceKeys(USER, 2)
    h.key = { version: 2, key: device.dataKey } satisfies ValueKey
    await create("家族")
    expect(sent(1).encryption!.groupId).not.toBe(sent(0).encryption!.groupId)
  })

  it("鍵の受け取りに失敗しても、作成は成功とする（次の同期で受け取る）", async () => {
    keyring.refresh.mockRejectedValue(new Error("network"))
    await expect(createHook()("家族")).resolves.toBeUndefined()
  })
})
