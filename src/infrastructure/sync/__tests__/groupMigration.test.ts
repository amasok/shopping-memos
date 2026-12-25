// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import type { MemberGroup } from "@/modules/e2ee/application/client/groupKeyring"
import type { GroupMembersState } from "@/modules/e2ee/application/client/groupHandover"
import {
  decryptValue,
  generateGroupKey,
  importGroupValueKey,
  memberProof,
  type GroupKey,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { createDeviceKeys } from "@/test/groupKeyDevice"
import { serverError } from "@/test/trpcErrors"
import { createGroupMigration, MAX_FINISH_ROUNDS, START_RECHECK_MS, type GroupMigrationApi } from "../groupMigration"
import { createGroupRotation, type GroupRotationApi } from "../groupRotation"

/** 切り替えと入れ替えの、サーバーの答えごとの動き（#300 の 2.4。実 DB を通す確かめは groupSwitch.db.test.ts） */
const USER = "11111111-1111-4111-8111-111111111111"
const OTHER = "22222222-2222-4222-8222-222222222222"
const GROUP = "33333333-3333-4333-8333-333333333333"
const ITEM = "00000000-0000-4000-8000-000000000001"
const go = () => false

async function setup(state: MemberGroup["state"], over: Partial<GroupMembersState> = {}) {
  const [device, other] = [await createDeviceKeys(USER), await createDeviceKeys(OTHER)]
  const key: GroupKey = generateGroupKey(GROUP, 1)
  const valueKey = await importGroupValueKey(key)
  const own: ValueKey = { version: 1, key: device.dataKey }
  const local = { state, isRotating: false, hasKey: state !== "plain", isOpen: true, time: 0 }
  const member = async ({ userId, identity }: typeof device) => ({
    userId, publicKey: identity.publicKey as string | null, ready: true, hasWrap: true,
    memberProof: (await memberProof(key, userId, identity.publicKey)) as string | null,
  })
  const server: GroupMembersState = {
    state, currentKeyId: state === "plain" ? null : key.keyId, rotationNeeded: false, startAllowed: true,
    members: [await member(device), await member(other)], ...over,
  }
  const keyring = {
    memberGroups: () => [{ groupId: GROUP, state: local.state, plainSynced: true, rotationNeeded: local.isRotating }],
    openOwnIdentity: vi.fn(async () => device.identity),
    withCurrentKey: vi.fn(async <T>(_: string, work: (k: GroupKey, o: ValueKey) => Promise<T>) =>
      local.hasKey && local.isOpen ? work({ ...key, raw: key.raw.slice() }, own) : null
    ),
    refresh: vi.fn(async () => {}),
    getView: () => ({
      isReady: () => local.isOpen,
      isRotating: () => local.isRotating,
      currentKeyId: () => key.keyId,
      currentKey: () => (local.hasKey && local.isOpen ? valueKey : null),
    }),
  }
  const api = {
    getState: vi.fn<GroupMigrationApi["getState"]>(async () => server),
    start: vi.fn<GroupMigrationApi["start"]>(async () => {}),
    pendingRows: vi.fn<GroupMigrationApi["pendingRows"]>(async () => ({ rows: [] })),
    reencrypt: vi.fn<GroupMigrationApi["reencrypt"]>(async ({ rows }) => ({ updated: rows.length, skipped: 0 })),
    complete: vi.fn<GroupMigrationApi["complete"]>(async () => {}),
    rotate: vi.fn<GroupRotationApi["rotate"]>(async () => {}),
  }
  const params = { userId: USER, api, keyring: keyring as never }
  const migration = createGroupMigration({
    ...params, keys: { currentKey: () => (local.isOpen ? own : null) }, now: () => local.time,
  })
  return { api, keyring, server, local, migration, rotate: createGroupRotation(params), key, valueKey, other }
}
const row = (name: string, updatedAt = "t1") => ({ table: "items" as const, id: ITEM, updatedAt, values: { name } })

describe("切り替えを始める", () => {
  it("全員の公開鍵で包んだ鍵を送り、鍵を受け取り直す", async () => {
    const t = await setup("plain")
    await t.migration.startGroups(go)
    expect(t.api.start.mock.calls[0][0].others).toMatchObject([{ userId: OTHER, publicKey: t.other.identity.publicKey }])
    expect(t.keyring.refresh).toHaveBeenCalledWith([GROUP])
  })

  it.each([
    ["スイッチが off", { startAllowed: false }],
    ["準備がまだの人がいる", { members: [{ userId: OTHER, publicKey: null, memberProof: null, ready: false, hasWrap: false }] }],
    [
      "公開鍵の形が壊れた人がいる",
      { members: [{ userId: OTHER, publicKey: "broken", memberProof: null, ready: true, hasWrap: false }] },
    ],
  ])("%s なら始めず、しばらくサーバーに尋ねない", async (_, over) => {
    const t = await setup("plain", over)
    await t.migration.startGroups(go)
    await t.migration.startGroups(go)
    expect(t.api.getState).toHaveBeenCalledTimes(1)
    t.local.time = START_RECHECK_MS
    await t.migration.startGroups(go)
    expect(t.api.getState).toHaveBeenCalledTimes(2)
    expect(t.api.start).not.toHaveBeenCalled()
  })

  it("負けたら、先に入った鍵を受け取る", async () => {
    const t = await setup("plain")
    t.api.start.mockRejectedValue(serverError(E2EE_ERRORS.groupAlreadyStarted))
    await t.migration.startGroups(go)
    expect(t.keyring.refresh).toHaveBeenCalledWith([GROUP])
  })

  it.each([E2EE_ERRORS.groupMembersChanged, E2EE_ERRORS.groupNotReady, E2EE_ERRORS.groupEncryptionOff])(
    "%s で断られても失敗にせず、鍵も受け取らない",
    async (code) => {
      const t = await setup("plain")
      t.api.start.mockRejectedValue(serverError(code))
      await t.migration.startGroups(go)
      expect(t.keyring.refresh).not.toHaveBeenCalled()
    }
  )

  it("作っている間に鍵が閉じたら送らない", async () => {
    const t = await setup("plain")
    t.keyring.openOwnIdentity.mockImplementationOnce(async () => {
      t.local.isOpen = false
      return (await createDeviceKeys(USER)).identity
    })
    await t.migration.startGroups(go)
    expect(t.api.start).not.toHaveBeenCalled()
  })

  it("一度暗号化したと知ったグループは、始め直さない", async () => {
    const t = await setup("encrypted", { state: "plain" })
    await t.migration.startGroups(go)
    expect(t.api.getState).not.toHaveBeenCalled()
  })
})

describe("サーバーに残った平文を暗号化し直す", () => {
  it("平文を包んで送り、なくなったら完了する。`e1.` に見える文字列も包む", async () => {
    const t = await setup("switching")
    const looksSealed = "e1.p1.AAAA"
    t.api.pendingRows.mockResolvedValueOnce({ rows: [row(looksSealed)] })
    const onCompleted = vi.fn(async () => {})
    await t.migration.finishGroups(go, onCompleted)
    const sent = t.api.reencrypt.mock.calls[0][0].rows[0]
    expect(sent).toMatchObject({ id: ITEM, baseUpdatedAt: "t1" })
    const name = (sent.values as { name: string }).name
    expect(name.startsWith(`e1.g${t.key.keyId}.`)).toBe(true)
    expect(await decryptValue(t.valueKey, { table: "items", column: "name", rowId: ITEM }, name)).toBe(looksSealed)
    expect(t.api.complete).toHaveBeenCalledTimes(1)
    expect(onCompleted).toHaveBeenCalledTimes(1)
  })

  it("同じ行が書けないままなら打ち切る", async () => {
    const t = await setup("switching")
    t.api.pendingRows.mockResolvedValue({ rows: [row("卵")] })
    t.api.reencrypt.mockResolvedValue({ updated: 0, skipped: 1 })
    await expect(t.migration.finishGroups(go, async () => {})).rejects.toThrow("進みませんでした")
    expect(t.api.reencrypt).toHaveBeenCalledTimes(4)
  })

  it("サーバーが「進んだ」と答え続けても、上限で終わり、次の同期で続ける", async () => {
    const t = await setup("switching")
    t.api.pendingRows.mockResolvedValue({ rows: [row("卵")] })
    await t.migration.finishGroups(go, async () => {})
    expect(t.api.reencrypt).toHaveBeenCalledTimes(MAX_FINISH_ROUNDS)
    expect(t.api.complete).not.toHaveBeenCalled()
    t.api.pendingRows.mockResolvedValue({ rows: [] })
    await t.migration.finishGroups(go, async () => {})
    expect(t.api.complete).toHaveBeenCalledTimes(1)
  })

  it("鍵が替わったと断られたら、状態を取り直して次の同期に任せる", async () => {
    const t = await setup("switching")
    t.api.pendingRows.mockResolvedValue({ rows: [row("卵")] })
    t.api.reencrypt.mockRejectedValue(serverError(E2EE_ERRORS.groupKeyOutdated))
    await t.migration.finishGroups(go, async () => {})
    expect(t.keyring.refresh).toHaveBeenCalledWith([GROUP])
    expect(t.api.complete).not.toHaveBeenCalled()
  })

  it("行を受け取る間に鍵が閉じたら、送らずに止まる", async () => {
    const t = await setup("switching")
    t.api.pendingRows.mockImplementation(async () => {
      t.local.isOpen = false
      return { rows: [row("卵")] }
    })
    await t.migration.finishGroups(go, async () => {})
    expect(t.api.reencrypt).not.toHaveBeenCalled()
  })
})

describe("鍵の入れ替え", () => {
  const rotating = async (over: Partial<GroupMembersState> = {}) => {
    const t = await setup("encrypted", { rotationNeeded: true, ...over })
    t.local.isRotating = true
    return t
  }

  it("待っているグループがなければ通信しない", async () => {
    const t = await setup("encrypted")
    await t.rotate(go)
    expect(t.api.getState).not.toHaveBeenCalled()
  })

  it("証しの合う人に包み、合わない人・公開鍵のない人は除き、鍵待ちの人は送らない", async () => {
    const t = await rotating()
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
    const t = await rotating()
    t.api.rotate.mockRejectedValue(serverError(E2EE_ERRORS.groupMembersChanged))
    await t.rotate(go)
    expect(t.api.getState).toHaveBeenCalledTimes(3)
  })

  it("ほかの端末が先に入れ替えていたら、送らずに受け取る", async () => {
    const t = await rotating({ rotationNeeded: false })
    await t.rotate(go)
    expect(t.api.rotate).not.toHaveBeenCalled()
    expect(t.keyring.refresh).toHaveBeenCalledWith([GROUP])
  })

  it("通信に失敗したら、その失敗を伝える", async () => {
    const t = await rotating()
    t.api.rotate.mockRejectedValue(new Error("network"))
    await expect(t.rotate(go)).rejects.toThrow("network")
  })
})
