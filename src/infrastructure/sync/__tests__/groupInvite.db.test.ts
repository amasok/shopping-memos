// @vitest-environment node
import "fake-indexeddb/auto"
import { eq } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createItem } from "@/infrastructure/local/catalogRepository"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { approveRequest, requestJoin, withConfirmationNumbers } from "@/modules/e2ee/application/client/groupInvites"
import { createQrInvite, openScannedQr } from "@/modules/e2ee/application/client/groupQr"
import { generateIdentityKey, parseQrInvite } from "@/modules/e2ee/domain/crypto"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createGroupApps } from "@/test/groupApp"
import type { TestDevice } from "@/test/groupKeyDevice"

/**
 * メールの招待・申し込み・承認と、QR コードでの参加を、2 人の端末のエンジンと本物のサーバーで確かめる（#300 の 2.6）。メールは送らない
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/groupInviteMail", () => ({ sendGroupInviteMail: vi.fn(async () => "sent") }))

describe.skipIf(!TEST_DB_URL)("メールの招待と承認、QR コードでの参加（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let fixture: ReturnType<typeof createE2eeFixture>
  let groups: ReturnType<typeof createEncryptedGroups>
  let apps: ReturnType<typeof createGroupApps>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    const routers = (await import("@/infrastructure/trpc/routers")).appRouter
    fixture = createE2eeFixture(db)
    groups = createEncryptedGroups(db, fixture)
    apps = createGroupApps((userId) => routers.createCaller({ userId, clientIp: "203.0.113.9" }))
  })
  beforeEach(() => {
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    resetRateLimiters()
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await apps.closeAll()
  })
  afterAll(async () => {
    await fixture?.cleanup()
  })

  type App = Awaited<ReturnType<typeof apps.open>>
  const email = (userId: string) => `${userId}@example.com`

  /** 商品「卵」のある、暗号化したグループのオーナーと、招待された人の端末 */
  async function invited() {
    const { devices, groupId } = await groups.encrypted(1)
    const jiro = await groups.device()
    const owner = await apps.open(devices[0])
    await createItem(owner.store, { name: "卵", quantity: 1, tagIds: [], groupId })
    await owner.engine.sync()
    const guest = await apps.open(jiro)
    await owner.caller.groupInvites.invite({ groupId, email: email(jiro.userId) })
    const [invite] = await guest.caller.groupInvites.listReceived()
    return { owner, guest, groupId, invite, jiro }
  }
  const request = (guest: App, inviteId: string) => requestJoin(guest.keyring, guest.caller.groupInvites, inviteId)
  const shown = async (owner: App, groupId: string) =>
    withConfirmationNumbers(await owner.caller.groupInvites.listRequests({ groupId }))

  // Scenario: 承認すると前の商品も読める
  it("申し込んで承認されると、次の同期で、前からの商品とグループの名前を読める", async () => {
    const { owner, guest, groupId, invite } = await invited()
    await request(guest, invite.id)
    await guest.engine.sync()
    expect(await guest.names(groupId)).toEqual([])

    await owner.engine.sync()
    expect(owner.keyring.getRequestCounts().get(groupId)).toBe(1)
    const [applied] = await shown(owner, groupId)
    await approveRequest(owner.keyring, owner.caller.groupInvites, groupId, applied)
    await owner.engine.sync()
    expect(owner.keyring.getRequestCounts().has(groupId)).toBe(false)

    await guest.engine.sync()
    expect(await guest.names(groupId)).toEqual(["卵"])
    expect(await guest.groupNames()).toEqual(await owner.groupNames())
    await createItem(guest.store, { name: "パン", quantity: 1, tagIds: [], groupId })
    await guest.engine.sync()
    await owner.engine.sync()
    expect((await owner.names(groupId)).sort()).toEqual(["パン", "卵"].sort())
  })

  it("抜けた後にもう一度招待されて承認されると、また読める", async () => {
    const { owner, guest, groupId, invite, jiro } = await invited()
    const join = async (inviteId: string) => {
      await request(guest, inviteId)
      const [applied] = await shown(owner, groupId)
      await approveRequest(owner.keyring, owner.caller.groupInvites, groupId, applied)
      await guest.engine.sync()
    }
    await join(invite.id)
    await guest.caller.identity.removeMember({ groupId, userId: jiro.userId })
    await guest.engine.sync()
    expect(await guest.names(groupId)).toEqual([])
    // 抜けた後の鍵の入れ替え
    await owner.engine.sync()
    await owner.caller.groupInvites.invite({ groupId, email: email(jiro.userId) })
    const [again] = await guest.caller.groupInvites.listReceived()
    await join(again.id)
    expect(await guest.names(groupId)).toEqual(["卵"])
  })

  /** 呼び出しの入力を全部記録する API */
  function recorded<T extends object>(api: T) {
    const inputs: string[] = []
    const spy = new Proxy(api, {
      get: (target, name) => (input: unknown) => {
        inputs.push(JSON.stringify(input))
        return (target as Record<string | symbol, (value: unknown) => Promise<unknown>>)[name](input)
      },
    })
    return { spy, inputs }
  }
  async function readerOf(app: App, { userId, generation, dataKey }: TestDevice) {
    return { userId, own: { version: generation, key: dataKey }, identity: (await app.keyring.openOwnIdentity())! }
  }

  // Scenario: QR コードを読むと承認なしで参加できる、QR の秘密はサーバーに届かない、QR で参加した人の招待は残らない
  it("QR コードを読むと承認なしで参加でき、前の商品も読める。秘密は、どちらの要求にも入らない", async () => {
    const { owner, guest, groupId, invite, jiro } = await invited()
    await request(guest, invite.id)
    const [sent, received] = [recorded(owner.caller.groupInvites), recorded(guest.caller.groupInvites)]
    const { text } = await createQrInvite(owner.keyring, sent.spy, groupId)
    const secret = text.split(":").at(-1)!

    const group = await openScannedQr(received.spy, await readerOf(guest, jiro), parseQrInvite(text)!)
    expect(group.name).toBe((await owner.groupNames())[0])
    await group.join()
    await guest.engine.sync()
    expect(await guest.names(groupId)).toEqual(["卵"])
    expect([sent.inputs.length, received.inputs.length]).toEqual([1, 2])
    for (const input of [...sent.inputs, ...received.inputs]) expect(input).not.toContain(secret)

    expect(await guest.caller.groupInvites.listReceived()).toEqual([])
    await owner.engine.sync()
    expect(owner.keyring.getRequestCounts().size).toBe(0)
    // 使わなかった申し込みの記録で、後から届いた鍵を受け取らない
    await guest.engine.sync()
    expect((await guest.local.keyStore.get("groupKeys")) as object).toMatchObject({ joinRequests: [] })
  })

  it("抜けた後に QR コードで入り直しても、読める", async () => {
    const { owner, guest, groupId, jiro } = await invited()
    const join = async () => {
      const { text } = await createQrInvite(owner.keyring, owner.caller.groupInvites, groupId)
      await (await openScannedQr(guest.caller.groupInvites, await readerOf(guest, jiro), parseQrInvite(text)!)).join()
      await guest.engine.sync()
    }
    await join()
    await guest.caller.identity.removeMember({ groupId, userId: jiro.userId })
    await guest.engine.sync()
    await owner.engine.sync()
    await join()
    expect(await guest.names(groupId)).toEqual(["卵"])
  })

  it("閉じた QR コードでは、名前も見えない", async () => {
    const { owner, guest, groupId, jiro } = await invited()
    const { id, text } = await createQrInvite(owner.keyring, owner.caller.groupInvites, groupId)
    await owner.caller.groupInvites.closeQr({ groupId, qrId: id })
    await expect(
      openScannedQr(guest.caller.groupInvites, await readerOf(guest, jiro), parseQrInvite(text)!)
    ).rejects.toMatchObject({ message: "E2EE_GROUP_QR_INVALID" })
  })

  // Scenario: すり替えられた公開鍵は確認番号で気づける
  it("サーバーが公開鍵を替えて見せると、オーナーの画面の確認番号が、申し込んだ人の番号と違う", async () => {
    const { owner, guest, groupId, invite, jiro } = await invited()
    await request(guest, invite.id)
    const identity = (await guest.keyring.openOwnIdentity())!
    const [own] = await withConfirmationNumbers([{ userId: jiro.userId, publicKey: identity.publicKey }])
    const [applied] = await shown(owner, groupId)
    expect(own.confirmation).toMatch(/^\d{4}( \d{4}){4}$/)
    expect(applied.confirmation).toBe(own.confirmation)

    const fake = await generateIdentityKey(jiro.dataKey, jiro.userId, jiro.generation)
    const [swapped] = await withConfirmationNumbers([{ ...applied, publicKey: fake.publicKey }])
    expect(swapped.confirmation).not.toBe(own.confirmation)
    // 本物の登録と違う公開鍵では、承認も通らない
    await expect(
      approveRequest(owner.keyring, owner.caller.groupInvites, groupId, swapped)
    ).rejects.toMatchObject({ message: "E2EE_IDENTITY_CHANGED" })
    expect(await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, groupId))).toHaveLength(1)
  })
})
