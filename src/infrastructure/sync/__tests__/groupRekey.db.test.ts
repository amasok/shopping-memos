// @vitest-environment node
import "fake-indexeddb/auto"
import { eq } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createItem } from "@/infrastructure/local/catalogRepository"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { approveRequest, requestRekey, withConfirmationNumbers } from "@/modules/e2ee/application/client/groupInvites"
import { createQrInvite, openScannedQr } from "@/modules/e2ee/application/client/groupQr"
import { parseQrInvite } from "@/modules/e2ee/domain/crypto"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createGroupApps } from "@/test/groupApp"

/**
 * 鍵をなくしたメンバーへの渡し直しを、3 人の端末のエンジンと本物のサーバーで確かめる（#300 の 2.7。design.md の D6）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("鍵の渡し直し（実 DB）", () => {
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

  /** 3 人のグループ。3 人目は、包みも端末の写しもない（鍵を作り直した後と同じ） */
  async function lost() {
    const { devices, groupId, key } = await groups.encrypted(3)
    await groups.openApp(devices[1], key)
    const [owner, member] = [await apps.open(devices[0]), await apps.open(devices[1])]
    await createItem(owner.store, { name: "卵", quantity: 1, tagIds: [], groupId })
    await owner.engine.sync()
    await db.delete(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.userId, devices[2].userId))
    return { owner, member, waiting: await apps.open(devices[2]), groupId, device: devices[2] }
  }
  const holds = (app: App, groupId: string) => app.keyring.getView().currentKey(groupId) !== null
  const ask = (app: App, groupId: string) => requestRekey(app.keyring, app.caller.groupInvites, groupId)
  const requests = async (app: App, groupId: string) =>
    withConfirmationNumbers(await app.caller.groupInvites.listRequests({ groupId }))

  it("オーナーでないメンバーも承認でき、申し込んだ端末は次の同期で前からの商品を読める", async () => {
    const { owner, member, waiting, groupId, device } = await lost()
    expect(holds(waiting, groupId)).toBe(false)
    await ask(waiting, groupId)
    // 自分の申し込みは、自分では承認できない
    expect(await requests(waiting, groupId)).toEqual([])
    await member.engine.sync()
    const [applied] = await requests(member, groupId)
    expect(applied).toMatchObject({ kind: "rekey", userId: device.userId })
    await approveRequest(member.keyring, member.caller.groupInvites, groupId, applied)

    await waiting.engine.sync()
    expect(await waiting.names(groupId)).toEqual(["卵"])
    await createItem(waiting.store, { name: "パン", quantity: 1, tagIds: [], groupId })
    await waiting.engine.sync()
    await owner.engine.sync()
    expect((await owner.names(groupId)).sort()).toEqual(["パン", "卵"].sort())
    expect(await requests(owner, groupId)).toEqual([])
    // 受け取った鍵は本人の鍵で包み直されて、次に開いた端末でもそのまま使える
    expect(holds(await apps.open(device), groupId)).toBe(true)
  })

  it("申し込んでいない別の端末は、承認で届いた鍵を受け取らない。申し込んだ端末が受け取った後は使える", async () => {
    const { owner, waiting, groupId, device } = await lost()
    const second = await apps.open(device)
    await ask(waiting, groupId)
    const [applied] = await requests(owner, groupId)
    await approveRequest(owner.keyring, owner.caller.groupInvites, groupId, applied)
    await second.engine.sync()
    expect(holds(second, groupId)).toBe(false)
    await waiting.engine.sync()
    expect(holds(waiting, groupId)).toBe(true)
    await second.engine.sync()
    expect(await second.names(groupId)).toEqual(["卵"])
  })

  it("鍵待ちの間に書いた変更は、鍵を受け取った後に送られる", async () => {
    const { owner, waiting, groupId } = await lost()
    await createItem(waiting.store, { name: "牛乳", quantity: 1, tagIds: [], groupId }).catch(() => {})
    const queued = await waiting.local.syncQueue.count()
    await waiting.engine.sync()
    expect(await waiting.local.syncQueue.count()).toBe(queued)
    await ask(waiting, groupId)
    const [applied] = await requests(owner, groupId)
    await approveRequest(owner.keyring, owner.caller.groupInvites, groupId, applied)
    await waiting.engine.sync()
    await waiting.engine.sync()
    expect(await waiting.local.syncQueue.count()).toBe(0)
    await owner.engine.sync()
    expect((await owner.names(groupId)).length).toBe(queued > 0 ? 2 : 1)
  })

  it("鍵を持つメンバーの QR コードを読むと、承認なしで受け取れる", async () => {
    const { member, waiting, groupId, device } = await lost()
    // メンバーは、オーナーでなくても渡し直しの QR コードを作れる
    const { text } = await createQrInvite(member.keyring, member.caller.groupInvites, groupId)
    const reader = {
      userId: device.userId,
      own: { version: device.generation, key: device.dataKey },
      identity: (await waiting.keyring.openOwnIdentity())!,
    }
    await (await openScannedQr(waiting.caller.groupInvites, reader, parseQrInvite(text)!)).join()
    await waiting.engine.sync()
    expect(await waiting.names(groupId)).toEqual(["卵"])
  })
})
