// @vitest-environment node
import "fake-indexeddb/auto"
import { eq } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createItem } from "@/infrastructure/local/catalogRepository"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { approveRequest, requestJoin, withConfirmationNumbers } from "@/modules/e2ee/application/client/groupInvites"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createGroupApps } from "@/test/groupApp"

/**
 * 招待の期限と、端末の申し込みの記録がずれる場合（#300 の 2.6）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/groupInviteMail", () => ({ sendGroupInviteMail: vi.fn(async () => "sent") }))

describe.skipIf(!TEST_DB_URL)("招待の期限と申し込みの記録（実 DB）", () => {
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

  it("申し込みの後に招待が切れ、掃除の前に招待し直されて承認されても、読める", async () => {
    const { devices, groupId } = await groups.encrypted(1)
    const jiro = await groups.device()
    const owner = await apps.open(devices[0])
    await createItem(owner.store, { name: "卵", quantity: 1, tagIds: [], groupId })
    await owner.engine.sync()
    const guest = await apps.open(jiro)
    const address = `${jiro.userId}@example.com`
    await owner.caller.groupInvites.invite({ groupId, email: address })
    const [invite] = await guest.caller.groupInvites.listReceived()
    await requestJoin(guest.keyring, guest.caller.groupInvites, invite.id)

    // 招待の 7 日が過ぎ、掃除の前に申し込んだ端末が同期する（期限を過ぎた招待は一覧に出ない）。
    // DB の行を期限切れのまま長く置くと、同じ DB を使うほかのテストの掃除が消すので、行を変えるのは招待し直す直前にする
    guest.api.listReceivedInvites.mockResolvedValue([])
    await guest.engine.sync()
    await guest.engine.sync()
    guest.api.listReceivedInvites.mockImplementation(() => guest.caller.groupInvites.listReceived())
    await db
      .update(schema.groupEmailInvites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.groupEmailInvites.groupId, groupId))
    await owner.caller.groupInvites.invite({ groupId, email: address })
    // 前の申し込みが残っていて「承認を待っています」だが、端末の記録は片づいているので、画面は「この端末でも受け取る」を出す
    expect(await guest.caller.groupInvites.listReceived()).toMatchObject([{ id: invite.id, requested: true }])
    expect(await guest.keyring.hasJoinRequest(invite.id)).toBe(false)
    await requestJoin(guest.keyring, guest.caller.groupInvites, invite.id)
    expect(await guest.keyring.hasJoinRequest(invite.id)).toBe(true)
    const [applied] = await withConfirmationNumbers(await owner.caller.groupInvites.listRequests({ groupId }))
    await approveRequest(owner.keyring, owner.caller.groupInvites, groupId, applied)
    await guest.engine.sync()
    await guest.engine.sync()

    expect(await guest.names(groupId)).toEqual(["卵"])
  })
})
