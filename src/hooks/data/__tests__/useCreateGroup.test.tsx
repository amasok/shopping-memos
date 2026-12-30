import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { importGroupValueKey, openSelfWrap, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { createGroupSchema, type CreateGroupInput } from "@/shared/schemas/group"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { decryptValue } from "@/modules/e2ee/domain/crypto"
import { IdentityNotReadyError } from "@/modules/e2ee/application/client/groupInvites"
import { GroupCreationWaitError } from "@/modules/e2ee/application/client/newGroup"

/** グループの作成（#300 の 2.5。design-migration.md の「新しいグループ」） */
const USER = "11111111-1111-4111-8111-111111111111"

const h = vi.hoisted(() => ({
  create: vi.fn(),
  sync: vi.fn(),
  key: null as unknown,
  keyring: undefined as unknown,
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: USER } }) }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ groupKeyring: h.keyring, sync: h.sync }) }))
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
  h.sync.mockReset().mockResolvedValue(undefined)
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

  it("公開鍵の登録がまだなら、何も送らずに準備を求める（#438）", async () => {
    keyring.openOwnIdentity.mockResolvedValue(null)
    await expect(createHook()("家族")).rejects.toThrow(IdentityNotReadyError)
    expect(h.create).not.toHaveBeenCalled()
  })

  it.each([E2EE_ERRORS.identityMissing, E2EE_ERRORS.identityChanged, E2EE_ERRORS.identityProofInvalid])(
    "サーバーが %s で断ったら、準備を求める",
    async (code) => {
      h.create.mockRejectedValue(refusal(code))
      await expect(createHook()("家族")).rejects.toThrow(IdentityNotReadyError)
      expect(h.create).toHaveBeenCalledTimes(1)
      expect(h.sync).not.toHaveBeenCalled()
    }
  )

  it.each([
    ["鍵が閉じている", () => void (h.key = null)],
    ["鍵束の用意がまだ", () => void (h.keyring = undefined)],
    [
      "確かめている間に鍵が閉じた",
      () =>
        void keyring.openOwnIdentity.mockImplementation(async () => {
          h.key = null
          return null
        }),
    ],
  ])("%s なら、何も送らずに待ってもらう", async (_, arrange) => {
    arrange()
    const error = await createHook()("家族").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GroupCreationWaitError)
    expect((error as Error).message).toBe("鍵を確かめています。少し待ってから、もう一度お試しください")
    expect(h.create).not.toHaveBeenCalled()
  })

  it("個人のデータの移行がまだなら、1 回だけ同期してやり直す", async () => {
    h.create.mockRejectedValueOnce(refusal(E2EE_ERRORS.groupNotReady))
    h.sync.mockImplementation(async () => expect(h.create).toHaveBeenCalledTimes(1))
    await createHook()("家族")
    expect(h.sync).toHaveBeenCalledTimes(1)
    expect(h.create).toHaveBeenCalledTimes(2)
    expect(createGroupSchema.safeParse(sent(1)).success).toBe(true)
  })

  it.each([
    ["同期しても移行が終わらない", async () => {}],
    ["同期に失敗した", async () => Promise.reject(new Error("network"))],
  ])("%s なら、平文のグループは作らずに待ってもらう", async (_, sync) => {
    h.create.mockRejectedValue(refusal(E2EE_ERRORS.groupNotReady))
    h.sync.mockImplementation(sync)
    const error = await createHook()("家族").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GroupCreationWaitError)
    expect((error as Error).message).toBe(
      "個人のデータの暗号化が終わると作れます。少し待ってから、もう一度お試しください"
    )
    expect(h.sync).toHaveBeenCalledTimes(1)
    expect(h.create.mock.calls.map(([input]) => createGroupSchema.safeParse(input).success)).toEqual([true, true])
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
