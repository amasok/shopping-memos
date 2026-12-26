// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import type { GroupMembersState } from "@/modules/e2ee/application/client/groupHandover"
import { generateGroupKey, generateIdentityKey, memberProof, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { createDeviceKeys } from "@/test/groupKeyDevice"
import { serverError } from "@/test/trpcErrors"
import { createGroupRotation, type GroupRotationApi } from "../groupRotation"

/** 偽の応答をするサーバーに、入れ替えた鍵を渡させようとする（#300 の 2.4。design.md の D5） */
const USER = "11111111-1111-4111-8111-111111111111"
const OTHER = "22222222-2222-4222-8222-222222222222"
const THIRD = "44444444-4444-4444-8444-444444444444"
const GROUP = "33333333-3333-4333-8333-333333333333"

async function setup() {
  const [own, other] = [await createDeviceKeys(USER), await createDeviceKeys(OTHER)]
  const key = generateGroupKey(GROUP, 2)
  const ownKey: ValueKey = { version: 1, key: own.dataKey }
  const members: GroupMembersState["members"] = []
  const server: GroupMembersState = {
    state: "encrypted",
    currentKeyId: key.keyId,
    rotationNeeded: true,
    startAllowed: true,
    members,
  }
  const local = { hasKey: true }
  const handed: Uint8Array[] = []
  const keyring = {
    memberGroups: () => [{ groupId: GROUP, state: "encrypted" as const, plainSynced: true, rotationNeeded: true }],
    openOwnIdentity: vi.fn(async () => own.identity),
    withCurrentKey: vi.fn(async (_: string, work: (k: typeof key, o: ValueKey) => Promise<unknown>) => {
      const copy = { ...key, raw: key.raw.slice() }
      handed.push(copy.raw)
      return work(copy, ownKey)
    }),
    refresh: vi.fn(async () => {}),
    getView: () => ({ currentKeyId: () => key.keyId, currentKey: () => (local.hasKey ? {} : null) }),
  }
  const api = {
    getState: vi.fn<GroupRotationApi["getState"]>(async () => server),
    rotate: vi.fn<GroupRotationApi["rotate"]>(async () => {}),
  }
  const rotate = createGroupRotation({ userId: USER, api, keyring: keyring as never })
  const member = async (userId: string, publicKey: string, proof: Promise<string>) => ({
    userId,
    publicKey,
    memberProof: await proof,
    ready: true,
    hasWrap: true,
  })
  return { own, other, key, members, server, local, api, keyring, rotate, member, handed }
}

describe("鍵の入れ替えへの、偽の応答", () => {
  it.each([
    [
      "ほかの人の証しの使い回し",
      async (t: Awaited<ReturnType<typeof setup>>) =>
        t.member(THIRD, t.other.identity.publicKey, memberProof(t.key, OTHER, t.other.identity.publicKey)),
    ],
    [
      "前の公開鍵の証しを、別の公開鍵に付ける",
      async (t: Awaited<ReturnType<typeof setup>>) => {
        const swapped = await generateIdentityKey(t.own.dataKey, THIRD, 1)
        return t.member(THIRD, swapped.publicKey, memberProof(t.key, THIRD, t.other.identity.publicKey))
      },
    ],
    [
      "今の鍵でない鍵の証し",
      async (t: Awaited<ReturnType<typeof setup>>) =>
        t.member(THIRD, t.other.identity.publicKey, memberProof(generateGroupKey(GROUP, 1), THIRD, t.other.identity.publicKey)),
    ],
    [
      "証しは合うが、公開鍵の形をしていないもの",
      async (t: Awaited<ReturnType<typeof setup>>) => t.member(THIRD, "AAAA", memberProof(t.key, THIRD, "AAAA")),
    ],
  ])("%s には新しい鍵を包まず、ほかの人の入れ替えは進む", async (_, forge) => {
    const t = await setup()
    t.members.push(await t.member(OTHER, t.other.identity.publicKey, memberProof(t.key, OTHER, t.other.identity.publicKey)))
    t.members.push(await forge(t))
    await t.rotate(() => false)
    const [input] = t.api.rotate.mock.calls[0]
    expect(input.others.map(({ userId }) => userId)).toEqual([OTHER])
    expect(input.excluded).toEqual([THIRD])
  })

  it("送る要求に、生の鍵も端末の秘密も入らず、使った鍵は 0 で埋める", async () => {
    const t = await setup()
    await t.rotate(() => false)
    const [input] = t.api.rotate.mock.calls[0]
    const body = JSON.stringify(input)
    expect(body).not.toContain(Buffer.from(t.key.raw).toString("base64url"))
    expect(body).not.toContain(Buffer.from(t.key.raw).toString("base64"))
    expect(body).not.toContain(t.own.authKey)
    expect(t.handed).toHaveLength(1)
  })

  it("断りのエラーに、要求の中身を足さずに投げる", async () => {
    const t = await setup()
    const failure = serverError(E2EE_ERRORS.identityProofInvalid)
    t.api.rotate.mockRejectedValue(failure)
    await expect(t.rotate(() => false)).rejects.toBe(failure)
    expect(failure.message).toBe(E2EE_ERRORS.identityProofInvalid)
  })

  it("今の鍵を持たない端末は、サーバーに入れ替えを待つと言われても何も送らない", async () => {
    const t = await setup()
    t.local.hasKey = false
    await t.rotate(() => false)
    expect(t.api.getState).not.toHaveBeenCalled()
    expect(t.api.rotate).not.toHaveBeenCalled()
  })

  it("止められたら、状態も尋ねない", async () => {
    const t = await setup()
    await t.rotate(() => true)
    expect(t.api.getState).not.toHaveBeenCalled()
  })
})
