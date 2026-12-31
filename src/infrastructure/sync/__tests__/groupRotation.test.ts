// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import type { GroupMembersState } from "@/modules/e2ee/application/client/groupHandover"
import {
  generateGroupKey,
  importGroupValueKey,
  memberProof,
  type GroupKey,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { createDeviceKeys } from "@/test/groupKeyDevice"
import { serverError } from "@/test/trpcErrors"
import { createGroupRotation, type GroupRotationApi } from "../groupRotation"

/** 鍵の入れ替えの、サーバーの答えごとの動き（#300。実 DB を通す確かめは groupRotation.db.test.ts） */
const USER = "11111111-1111-4111-8111-111111111111"
const OTHER = "22222222-2222-4222-8222-222222222222"
const GROUP = "33333333-3333-4333-8333-333333333333"
const go = () => false

async function setup({ isRotating = true, ...over }: Partial<GroupMembersState> & { isRotating?: boolean } = {}) {
  const [device, other] = [await createDeviceKeys(USER), await createDeviceKeys(OTHER)]
  const key: GroupKey = generateGroupKey(GROUP, 1)
  const valueKey = await importGroupValueKey(key)
  const own: ValueKey = { version: 1, key: device.dataKey }
  const member = async ({ userId, identity }: typeof device) => ({
    userId, publicKey: identity.publicKey as string | null, ready: true, hasWrap: true,
    memberProof: (await memberProof(key, userId, identity.publicKey)) as string | null,
  })
  const server: GroupMembersState = {
    state: "encrypted", currentKeyId: key.keyId, rotationNeeded: isRotating,
    members: [await member(device), await member(other)], ...over,
  }
  const keyring = {
    memberGroups: () => [{ groupId: GROUP, state: "encrypted", plainSynced: true, rotationNeeded: isRotating }],
    openOwnIdentity: vi.fn(async () => device.identity),
    withCurrentKey: vi.fn(async <T>(_: string, work: (k: GroupKey, o: ValueKey) => Promise<T>) =>
      work({ ...key, raw: key.raw.slice() }, own)
    ),
    refresh: vi.fn(async () => {}),
    getView: () => ({ currentKeyId: () => key.keyId, currentKey: () => valueKey }),
  }
  const api = {
    getState: vi.fn<GroupRotationApi["getState"]>(async () => server),
    rotate: vi.fn<GroupRotationApi["rotate"]>(async () => {}),
  }
  return { api, keyring, server, rotate: createGroupRotation({ userId: USER, api, keyring: keyring as never }), key }
}

describe("鍵の入れ替え", () => {
  it("待っているグループがなければ通信しない", async () => {
    const t = await setup({ isRotating: false })
    await t.rotate(go)
    expect(t.api.getState).not.toHaveBeenCalled()
  })

  it("証しの合う人に包み、合わない人・公開鍵のない人は除き、鍵待ちの人は送らない", async () => {
    const t = await setup()
    const good = t.server.members[1]
    t.server.members.push(
      { ...good, userId: "swapped" },
      { ...good, userId: "no-key", publicKey: null },
      { ...good, userId: "waiting", hasWrap: false }
    )
    await t.rotate(go)
    const [input] = t.api.rotate.mock.calls[0]
    expect(input.others.map(({ userId }) => userId)).toEqual([OTHER])
    expect(input.excluded).toEqual(["swapped", "no-key"])
    expect(input).toMatchObject({ keyId: t.key.keyId, version: 2 })
    expect(JSON.stringify(input)).not.toContain(Buffer.from(t.key.raw).toString("base64url"))
  })

  it("メンバーが替わったと断られたら、読み直してやり直し、続くなら次の同期に任せる", async () => {
    const t = await setup()
    t.api.rotate.mockRejectedValue(serverError(E2EE_ERRORS.groupMembersChanged))
    await t.rotate(go)
    expect(t.api.getState).toHaveBeenCalledTimes(3)
  })

  it("ほかの端末が先に入れ替えていたら、送らずに受け取る", async () => {
    const t = await setup({ rotationNeeded: false })
    await t.rotate(go)
    expect(t.api.rotate).not.toHaveBeenCalled()
    expect(t.keyring.refresh).toHaveBeenCalledWith([GROUP])
  })

  it("通信に失敗したら、その失敗を伝える", async () => {
    const t = await setup()
    t.api.rotate.mockRejectedValue(new Error("network"))
    await expect(t.rotate(go)).rejects.toThrow("network")
  })
})
