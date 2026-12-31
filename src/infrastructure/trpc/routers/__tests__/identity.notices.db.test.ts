// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { GroupChoice } from "@/shared/schemas/accountDeletion"
import type { createAccountDeletions } from "@/test/accountDeletionDb"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createNotices } from "@/test/noticesDb"

/**
 * グループから外す・消す・引き継ぐときのお知らせ（#376 の 1.4）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

const ROUNDS = 10
const transfer = (groupId: string, successorId: string): GroupChoice => ({ groupId, action: "transfer", successorId })
const remove = (groupId: string): GroupChoice => ({ groupId, action: "delete" })

describe.skipIf(!TEST_DB_URL)("グループの出来事のお知らせ（実 DB）", () => {
  let client: import("postgres").Sql
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let router: typeof import("../identity").identityRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>
  let notices: ReturnType<typeof createNotices>
  let deletions: ReturnType<typeof createAccountDeletions>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    router = (await import("../identity")).identityRouter
    // ルーターと別の接続にして、退会の実行を本当に同時に動かす
    client = (await import("postgres")).default(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
    const other = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(other)
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
    notices = createNotices(db)
  })
  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  const caller = (userId: string) => router.createCaller({ userId } as never)
  const users = (n: number) => Promise.all(Array.from({ length: n }, () => fixture.user()))
  const waitingGroup = async (n: number) => {
    const { devices, groupId } = await encrypted.encrypted(n)
    return { groupId, ids: devices.map(({ userId }) => userId) }
  }
  const openedGroup = async (n: number) => {
    const ids = await users(n)
    return { groupId: await fixture.group(...ids), ids }
  }

  describe.each([
    ["全員が鍵を持つ", openedGroup],
    ["オーナーのほかは鍵が届いただけの", waitingGroup],
  ] as const)("%sグループ", (_name, create) => {
    // Scenario: 外された人にだけ届く
    it("外された人にだけ届き、自分で抜けた人とほかのメンバーには届かない", async () => {
      const { groupId, ids: [owner, b, c] } = await create(3)
      await caller(owner).removeMember({ groupId, userId: b })
      await caller(c).removeMember({ groupId, userId: c })
      expect(await notices.of(b)).toMatchObject([{ kind: "group_removed", groupId }])
      expect(await notices.of(c)).toEqual([])
      expect(await notices.of(owner)).toEqual([])
    })

    // Scenario: メンバーでない人を外してもお知らせはできない
    it("メンバーでない人・いない人・もう外した人を指定しても、応答は同じで、お知らせはできない", async () => {
      const { groupId, ids: [owner, member] } = await create(2)
      const stranger = await fixture.user()
      for (const userId of [stranger, crypto.randomUUID()]) {
        expect(await caller(owner).removeMember({ groupId, userId })).toEqual({ success: true })
        expect(await notices.of(userId)).toEqual([])
      }
      await caller(owner).removeMember({ groupId, userId: member })
      await notices.markAllRead(member)
      await caller(owner).removeMember({ groupId, userId: member })
      expect(await notices.of(member)).toHaveLength(1)
    })

    // Scenario: 消されたグループのメンバーに届く
    it("グループを消すと、オーナーを除くメンバーに届く", async () => {
      const { groupId, ids: [owner, b, c] } = await create(3)
      await caller(owner).deleteGroup({ id: groupId, confirmDataLoss: true })
      for (const userId of [b, c]) expect(await notices.of(userId)).toMatchObject([{ kind: "group_deleted", groupId }])
      expect(await notices.of(owner)).toEqual([])
    })
  })

  // Scenario: グループの名前とメンバーの名前が行に入らない
  it("お知らせの行には、グループの名前もメンバーの名前・アドレスも入らない", async () => {
    const [owner, member] = await users(2)
    const groupId = await fixture.group(owner, member)
    await db.update(schema.groups).set({ name: "わが家" }).where(drizzle.eq(schema.groups.id, groupId))
    await db.update(schema.users).set({ name: "はなこ" }).where(drizzle.eq(schema.users.id, owner))
    await caller(owner).deleteGroup({ id: groupId })
    const rows = await notices.of(member)
    expect(rows).toHaveLength(1)
    const saved = JSON.stringify(rows)
    for (const secret of ["わが家", "はなこ", "@example.com", owner]) expect(saved).not.toContain(secret)
  })

  it("鍵を持つ最後の人を外そうとして断られたら、お知らせはできない", async () => {
    const { devices, groupId } = await encrypted.encrypted(2)
    const [holder, waiting] = devices.map(({ userId }) => userId)
    const setRole = (userId: string, role: string) =>
      db.update(schema.groupMembers).set({ role }).where(
        drizzle.and(drizzle.eq(schema.groupMembers.groupId, groupId), drizzle.eq(schema.groupMembers.userId, userId))
      )
    await setRole(holder, "member")
    await setRole(waiting, "owner")
    await expect(caller(waiting).removeMember({ groupId, userId: holder })).rejects.toThrow()
    expect(await notices.of(holder)).toEqual([])
  })

  describe("退会の実行", () => {
    // Scenario: 退会でオーナーを引き継いだ人に届く
    it("引き継いだ人に引き継ぎ、消えたグループのほかのメンバーに削除が届き、ほかの人には届かない", async () => {
      const [owner, b, c, d] = await users(4)
      const kept = await fixture.group(owner, b, c)
      const gone = await fixture.group(owner, d)
      const joined = await fixture.group(c, owner)
      await deletions.request(owner, [transfer(kept, b), remove(gone)])
      expect((await deletions.execute(owner)).status).toBe("executed")
      expect(await notices.of(b)).toMatchObject([{ kind: "group_ownership_received", groupId: kept }])
      expect(await notices.of(d)).toMatchObject([{ kind: "group_deleted", groupId: gone }])
      expect(await notices.of(c)).toEqual([])
      expect(await deletions.rolesOf(joined)).toEqual({ [c]: "owner" })
    })

    // Scenario: 鍵を持つ最後の人の退会が残る人に届く（延期の分）・退会の流れが届く（延期の分）
    it("鍵を持つ最後の人として延期されると、本人に延期、残るメンバー全員に読めなくなるおそれが届く", async () => {
      const { groupId, ids: [owner, b, c] } = await waitingGroup(3)
      await deletions.request(owner, [transfer(groupId, b)])
      expect((await deletions.execute(owner)).status).toBe("postponed")
      expect(await notices.of(owner)).toMatchObject([{ kind: "deletion_postponed", groupId: "" }])
      for (const userId of [b, c]) expect(await notices.of(userId)).toMatchObject([{ kind: "group_key_loss", groupId }])
    })

    it("実行が途中で失敗したら、ほかの人のお知らせも残らない", async () => {
      const [owner, b] = await users(2)
      const groupId = await fixture.group(owner, b)
      await deletions.request(owner, [transfer(groupId, b)])
      await deletions.failingDelete(owner, async () => {
        await expect(deletions.execute(owner)).rejects.toThrow()
      })
      expect(await notices.of(b)).toEqual([])
    })

    it.each([false, true])("外すのと、外される人の退会が重なっても、どちらも成功する（見ていないお知らせがある: %s）", async (hasUnread) => {
      for (let i = 0; i < ROUNDS; i++) {
        const { groupId, ids: [owner, member] } = i % 2 ? await waitingGroup(2) : await openedGroup(2)
        if (hasUnread) {
          await db.insert(schema.notifications).values({
            id: crypto.randomUUID(), userId: member, kind: "group_removed", groupId, createdAt: new Date(),
          })
        }
        await deletions.request(member)
        const [removed, executed] = await Promise.all([
          caller(owner).removeMember({ groupId, userId: member }),
          deletions.execute(member),
        ])
        expect(removed).toEqual({ success: true })
        expect(executed.status).toBe("executed")
        expect(await notices.of(member)).toEqual([])
      }
    })

    it("グループを消すのと、メンバーの退会が重なっても、どちらも成功する", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const { groupId, ids: [owner, b, c] } = i % 2 ? await waitingGroup(3) : await openedGroup(3)
        await deletions.request(b)
        const [, executed] = await Promise.all([
          caller(owner).deleteGroup({ id: groupId, confirmDataLoss: true }),
          deletions.execute(b),
        ])
        expect(executed.status).toBe("executed")
        expect(await notices.of(b)).toEqual([])
        expect(await notices.kindsOf(c)).toEqual(["group_deleted"])
      }
    })
  })
})
