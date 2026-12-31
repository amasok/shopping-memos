// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { SYNC_WRITE_LIMITS } from "@/infrastructure/db/syncWriteWindow"
import { decryptValue, importGroupValueKey, memberProof, openSealedGroupKey, sealGroupKey } from "@/modules/e2ee/domain/crypto"
import type { createAccountDeletions } from "@/test/accountDeletionDb"
import { createE2eeFixture, rolledBack } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { accessOf, applicant, groupValue, rotation } from "@/test/groupKeyDevice"
import { withEmailHash } from "@/test/userRows"
import type { GroupChoice } from "@/shared/schemas/accountDeletion"

/**
 * 退会の実行（#360 の段階 2）を実 DB で確かめる。同時の操作は account-deletion-race.db.test.ts
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const DAY = 24 * 60 * 60 * 1000
const OLD = new Date("2026-01-01T00:00:00Z")

const transfer = (groupId: string, successorId: string): GroupChoice => ({ groupId, action: "transfer", successorId })
const remove = (groupId: string): GroupChoice => ({ groupId, action: "delete" })

describe.skipIf(!TEST_DB_URL)("退会の実行（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>
  let deletions: ReturnType<typeof createAccountDeletions>
  let executeAccountDeletion: typeof import("../infrastructure/accountDeletionExecution").executeAccountDeletion
  const departedHashes: string[] = []

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(db)
    executeAccountDeletion = (await import("../infrastructure/accountDeletionExecution")).executeAccountDeletion
  })

  afterAll(async () => {
    await deletions?.removeLoginEvents(departedHashes)
    await fixture?.cleanup()
    await client?.end()
  })

  const eq = (...args: Parameters<typeof drizzle.eq>) => drizzle.eq(...args)
  const joinedAt = (groupId: string, userId: string, at: Date) =>
    db
      .update(schema.groupMembers)
      .set({ joinedAt: at })
      .where(drizzle.and(eq(schema.groupMembers.groupId, groupId), eq(schema.groupMembers.userId, userId)))
  const leavePlain = (groupId: string, userId: string) =>
    db
      .delete(schema.groupMembers)
      .where(drizzle.and(eq(schema.groupMembers.groupId, groupId), eq(schema.groupMembers.userId, userId)))
  const login = (userId: string, createdAt: Date) => ({
    id: crypto.randomUUID(), userId, method: "passkey", ip: "203.0.113.5", userAgent: "TestBrowser", createdAt,
  })
  const hashOf = async (userId: string) => {
    const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId))
    departedHashes.push(user.emailHash)
    return user.emailHash
  }

  describe("実行してよいとき", () => {
    it("期限の前には消えず、期限ちょうどから実行する", async () => {
      const user = await fixture.user()
      const executeAfter = new Date("2026-03-08T00:00:00Z")
      await deletions.request(user, [], { executeAfter })
      expect(await deletions.execute(user, new Date(executeAfter.getTime() - 1))).toEqual({ status: "skipped" })
      expect(await deletions.exists(user)).toBe(true)
      expect(await deletions.execute(user, executeAfter)).toEqual({ status: "executed", email: `${user}@example.com` })
      expect(await deletions.exists(user)).toBe(false)
    })

    it("申し込みがなければ、何もしない", async () => {
      const user = await fixture.user()
      expect(await deletions.execute(user)).toEqual({ status: "skipped" })
      expect(await deletions.exists(user)).toBe(true)
    })

    it("別の環境の申し込みは実行しない", async () => {
      const user = await fixture.user()
      await deletions.request(user, [], { environment: "production" })
      expect(await executeAccountDeletion(db, user, { now: new Date(), environment: "preview" })).toEqual({
        status: "skipped",
      })
      expect(await deletions.exists(user)).toBe(true)
    })

    it("グループの選び方を読めなければ、例外にして何も変えない", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      await deletions.request(owner, [{ groupId: group, action: "transfer" } as never])
      await expect(deletions.execute(owner)).rejects.toThrow()
      expect(await deletions.exists(owner)).toBe(true)
      expect(await deletions.rolesOf(group)).toEqual({ [owner]: "owner", [member]: "member" })
    })
  })

  describe("本人のもの", () => {
    it("個人の行・鍵・セッション・同期の記録が消え、ほかの人の分は残る", async () => {
      const [user, other] = [await fixture.user("migrated"), await fixture.user("migrated")]
      const [mine, others] = [await fixture.rows(user, null, "牛乳"), await fixture.rows(other, null, "米")]
      const operation = (userId: string) => ({
        id: crypto.randomUUID(), userId, entity: "item", entityId: crypto.randomUUID(), operation: "create", payload: "{}",
      })
      await db.insert(schema.syncOperations).values([operation(user), operation(other)])
      await db.insert(schema.authSessions).values({
        id: crypto.randomUUID(), userId: user, token: crypto.randomUUID(), expiresAt: new Date(Date.now() + DAY),
      })
      await deletions.request(user)

      expect(await deletions.execute(user)).toMatchObject({ status: "executed" })

      expect(await deletions.exists(user)).toBe(false)
      expect(Object.values(await deletions.read(mine))).toEqual([undefined, undefined, undefined, undefined])
      expect(await db.select().from(schema.authSessions).where(eq(schema.authSessions.userId, user))).toEqual([])
      expect(await db.select().from(schema.e2eeKeySets).where(eq(schema.e2eeKeySets.userId, user))).toEqual([])
      expect(await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, user))).toEqual([])
      expect(await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, other))).toHaveLength(1)
      for (const row of Object.values(await deletions.read(others))) expect(row).toMatchObject({ userId: other, updatedAt: OLD })
    })

    it("本人あて・本人が出したメールの招待と、対になる参加の申し込みが消え、ほかの招待は残る", async () => {
      const [user, other, guest, stranger] = [
        await fixture.user(), await fixture.user(), await fixture.user(), await fixture.user(),
      ]
      const [group, elsewhere] = [await fixture.group(other, user), await fixture.group(other)]
      const invite = (groupId: string, createdBy: string, to: string) => ({
        ...withEmailHash({ email: `${to}@example.com` }),
        id: crypto.randomUUID(), groupId, createdBy, expiresAt: new Date(Date.now() + DAY),
      })
      const apply = (groupId: string, userId: string) => ({ groupId, userId, kind: "join", publicKey: "p" })
      await db.insert(schema.groupEmailInvites).values([
        invite(elsewhere, other, user), invite(group, user, guest), invite(group, other, stranger),
      ])
      await db.insert(schema.groupJoinRequests).values([
        apply(elsewhere, user), apply(group, guest), apply(group, stranger),
      ])
      await deletions.request(user)

      await deletions.execute(user)

      const groupIds = [group, elsewhere]
      const invites = await db.select().from(schema.groupEmailInvites).where(drizzle.inArray(schema.groupEmailInvites.groupId, groupIds))
      expect(invites.map((row) => row.email)).toEqual([`${stranger}@example.com`])
      const requests = await db.select().from(schema.groupJoinRequests).where(drizzle.inArray(schema.groupJoinRequests.groupId, groupIds))
      expect(requests.map((row) => row.userId)).toEqual([stranger])
    })

    it("アドレスを復号できなければ、メールの宛先だけをあきらめて実行する", async () => {
      const user = await fixture.user()
      await db.execute(drizzle.sql`UPDATE users SET email = 'v1.1.broken' WHERE id = ${user}`)
      await deletions.request(user)
      expect(await deletions.execute(user)).toEqual({ status: "executed", email: null })
      expect(await deletions.exists(user)).toBe(false)
    })
  })

  describe("ログイン履歴", () => {
    it("利用者から切り離され、アドレスの HMAC と日時・方法・IP・User-Agent だけを持って残り、閲覧の記録は消える", async () => {
      const [user, other] = [await fixture.user(), await fixture.user()]
      const hash = await hashOf(user)
      const at = [new Date(Date.now() - DAY), new Date(Date.now() - 2 * DAY)]
      await db.insert(schema.loginEvents).values([login(user, at[0]), login(user, at[1]), login(other, at[0])])
      const view = { id: crypto.randomUUID(), userId: user, reason: "問い合わせ", ip: "198.51.100.7", createdAt: at[0] }
      await db.insert(schema.authRecordViews).values(view)
      await deletions.request(user)

      await deletions.execute(user)

      const kept = await db
        .select()
        .from(schema.loginEvents)
        .where(eq(schema.loginEvents.emailHash, hash))
        .orderBy(drizzle.desc(schema.loginEvents.createdAt))
      const event = { userId: null, emailHash: hash, method: "passkey", ip: "203.0.113.5", userAgent: "TestBrowser" }
      expect(kept).toEqual(at.map((createdAt) => ({ ...event, id: expect.any(String), createdAt })))
      expect(await db.select().from(schema.authRecordViews).where(eq(schema.authRecordViews.id, view.id))).toEqual([])
      const others = await db.select().from(schema.loginEvents).where(eq(schema.loginEvents.userId, other))
      expect(others).toMatchObject([{ emailHash: null }])
    })

    it("アドレスを変えた記録も、利用者から切り離され、退会したときのアドレスの HMAC を持って残る（#462）", async () => {
      const [user, other] = [await fixture.user(), await fixture.user()]
      const hash = await hashOf(user)
      const change = (userId: string) => ({
        id: crypto.randomUUID(), userId, previousEmailHash: `before-${userId}`, ip: "203.0.113.5", createdAt: OLD,
      })
      const [mine, others] = [change(user), change(other)]
      await db.insert(schema.emailChanges).values([mine, others])
      await deletions.request(user)

      await deletions.execute(user)

      const read = (id: string) => db.select().from(schema.emailChanges).where(eq(schema.emailChanges.id, id))
      expect(await read(mine.id)).toEqual([{ ...mine, userId: null, emailHash: hash }])
      expect(await read(others.id)).toEqual([{ ...others, emailHash: null }])
      await db.delete(schema.emailChanges).where(eq(schema.emailChanges.id, mine.id))
    })

    it("退会した人の履歴も、90 日で消える", async () => {
      const { purgeAuthRecords } = await import("../infrastructure/authRecordPurge")
      const user = await fixture.user()
      const hash = await hashOf(user)
      await deletions.request(user)
      // 掃除は表の全体が対象なので、ほかのテストの行に触れない昔の時刻で、ほかから見えないトランザクションの中で確かめる
      const now = new Date("2010-01-01T00:00:00Z")
      const ago = (days: number) => new Date(now.getTime() - days * DAY)
      await rolledBack(db, async (tx) => {
        await tx.insert(schema.loginEvents).values([login(user, ago(91)), login(user, ago(89))])
        const options = { now: new Date(), environment: deletions.environment }
        expect(await executeAccountDeletion(tx, user, options)).toMatchObject({ status: "executed" })
        await purgeAuthRecords(tx, now)
        const kept = await tx.select().from(schema.loginEvents).where(eq(schema.loginEvents.emailHash, hash))
        expect(kept.map((row) => row.createdAt)).toEqual([ago(89)])
      })
    })
  })

  describe("残るグループ", () => {
    it("選んだ人がオーナーになり、足した商品・タグ・リストがそのまま残る", async () => {
      const [owner, chosen, first] = [await fixture.user(), await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, chosen, first)
      await joinedAt(group, first, OLD)
      const [mine, others] = [await fixture.rows(owner, group, "牛乳"), await fixture.rows(first, group, "米")]
      const inMine = await deletions.addListItem(first, mine.list, group)
      const inOthers = await deletions.addListItem(owner, others.list, group)
      const before = [await deletions.read(mine), await deletions.read(others)]
      await deletions.request(owner, [transfer(group, chosen)])

      expect(await deletions.execute(owner)).toMatchObject({ status: "executed" })

      expect(await deletions.rolesOf(group)).toEqual({ [chosen]: "owner", [first]: "member" })
      const after = await deletions.read(mine)
      for (const key of ["item", "tag", "list", "listItem"] as const) {
        // 替わるのは持ち主だけ。updated_at も進まない
        expect(after[key]).toEqual({ ...before[0][key], userId: chosen })
      }
      expect(await deletions.read(others)).toEqual(before[1])
      expect(await db.select().from(schema.itemTags).where(eq(schema.itemTags.itemId, mine.item))).toHaveLength(1)
      expect(await deletions.listItem(inMine)).toMatchObject({ userId: first, name: "卵", quantity: 3, checked: true })
      expect(await deletions.listItem(inOthers)).toMatchObject({ userId: first, name: "卵", quantity: 3, checked: true })
    })

    it("メンバーが退会すると、足したものは今のオーナーのものになって残る", async () => {
      const [owner, older, member] = [await fixture.user(), await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, older, member)
      await joinedAt(group, older, OLD)
      const ids = await fixture.rows(member, group, "牛乳")
      await deletions.request(member)
      await deletions.execute(member)
      expect(await deletions.rolesOf(group)).toEqual({ [owner]: "owner", [older]: "member" })
      for (const row of Object.values(await deletions.read(ids))) {
        expect(row).toMatchObject({ userId: owner, groupId: group, name: "牛乳", updatedAt: OLD })
      }
    })

    it("申し込みの後に作った（選んでいない）グループも引き継ぐ", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      await deletions.request(owner)
      const group = await fixture.group(owner, member)
      await deletions.execute(owner)
      expect(await deletions.rolesOf(group)).toEqual({ [member]: "owner" })
    })

    it("オーナーでなくなったグループは、「消す」を選んでいても残る", async () => {
      const [owner, former] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, former)
      const ids = await fixture.rows(owner, group, "牛乳")
      await deletions.request(former, [remove(group)])
      await deletions.execute(former)
      expect(await deletions.rolesOf(group)).toEqual({ [owner]: "owner" })
      expect((await deletions.read(ids)).item).toMatchObject({ userId: owner, groupId: group })
    })

    it("前に抜けたグループの行も残る", async () => {
      const [owner, former] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, former)
      const ids = await fixture.rows(former, group, "牛乳")
      const list = await fixture.rows(owner, group, "米")
      const added = await deletions.addListItem(former, list.list, group)
      await leavePlain(group, former)
      await deletions.request(former)
      await deletions.execute(former)
      for (const row of Object.values(await deletions.read(ids))) expect(row).toMatchObject({ userId: owner, groupId: group })
      expect(await deletions.listItem(added)).toMatchObject({ userId: owner })
    })

    it("ほかの人の個人のリストになったものに足した商品も残る", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const personal = await fixture.rows(owner, null, "米")
      const added = await deletions.addListItem(member, personal.list, null)
      await deletions.request(member)
      await deletions.execute(member)
      expect(await deletions.listItem(added)).toMatchObject({ userId: owner, listId: personal.list })
    })

    it("オーナーのいないグループでは、足したものは参加が一番古い人のものになる", async () => {
      const [gone, newer, older, user] = [
        await fixture.user(), await fixture.user(), await fixture.user(), await fixture.user(),
      ]
      const group = await fixture.group(gone, newer, older, user)
      await joinedAt(group, older, OLD)
      await leavePlain(group, gone)
      const ids = await fixture.rows(user, group, "牛乳")
      await deletions.request(user)
      await deletions.execute(user)
      expect((await deletions.read(ids)).item).toMatchObject({ userId: older, groupId: group })
      expect(await deletions.rolesOf(group)).toEqual({ [newer]: "member", [older]: "member" })
    })
  })

  describe("消えるグループ", () => {
    it("1 人のグループは、中の行と一緒に消える", async () => {
      const user = await fixture.user()
      const group = await fixture.group(user)
      const ids = await fixture.rows(user, group, "牛乳")
      await deletions.request(user)
      await deletions.execute(user)
      expect(await deletions.groupOf(group)).toBeUndefined()
      expect(Object.values(await deletions.read(ids))).toEqual([undefined, undefined, undefined, undefined])
    })

    it("メンバーのいないグループがあっても退会は終わり、そのグループも消える", async () => {
      const user = await fixture.user()
      const group = await fixture.group(user)
      const ids = await fixture.rows(user, group, "牛乳")
      await leavePlain(group, user)
      await deletions.request(user)
      expect(await deletions.execute(user)).toMatchObject({ status: "executed" })
      expect(await deletions.groupOf(group)).toBeUndefined()
      expect((await deletions.read(ids)).item).toBeUndefined()
    })

    it("「消す」を選ぶと、ほかの人の足したものはその人に残り、リストは持ち主のものだけが商品ごと残る", async () => {
      const [owner, member] = [await fixture.user("migrated"), await fixture.user("migrated")]
      const group = await fixture.group(owner, member)
      const [mine, others] = [await fixture.rows(owner, group, "牛乳"), await fixture.rows(member, group, "米")]
      const inMine = await deletions.addListItem(member, mine.list, group)
      const inOthers = await deletions.addListItem(owner, others.list, group)
      await deletions.request(owner, [remove(group)])

      await deletions.execute(owner)

      expect(await deletions.groupOf(group)).toBeUndefined()
      expect(Object.values(await deletions.read(mine))).toEqual([undefined, undefined, undefined, undefined])
      expect(await deletions.listItem(inMine)).toBeUndefined()
      for (const row of Object.values(await deletions.read(others))) {
        expect(row).toMatchObject({ userId: member, groupId: null, name: "米" })
        // 個人の行になったので、次の pull に出す
        expect(row!.updatedAt.getTime()).toBeGreaterThan(OLD.getTime())
      }
      expect(await deletions.listItem(inOthers)).toMatchObject({ userId: member, groupId: null, name: "卵" })
    })
  })

  describe("暗号化したグループ", () => {
    it("鍵を持つ人に引き継ぐと、行も暗号文もそのまま残り、鍵の入れ替えを待つ", async () => {
      let ids!: Awaited<ReturnType<typeof fixture.rows>>
      const { devices, groupId, key } = await encrypted.encrypted(2, async (group, [owner]) => {
        ids = await fixture.rows(owner.userId, group, "牛乳")
      })
      const [owner, member] = devices
      await encrypted.openApp(member, key)
      const before = await deletions.read(ids)
      await deletions.request(owner.userId, [transfer(groupId, member.userId)])

      expect(await deletions.execute(owner.userId)).toMatchObject({ status: "executed" })

      expect(await deletions.rolesOf(groupId)).toEqual({ [member.userId]: "owner" })
      expect((await deletions.groupOf(groupId))!.rotationNeededAt).not.toBeNull()
      const after = await deletions.read(ids)
      expect(after).toMatchObject({ item: { ...before.item, userId: member.userId }, listItem: { userId: member.userId } })
      const cell = { table: "items", column: "name", rowId: ids.item } as const
      expect(await decryptValue(await importGroupValueKey(key), cell, after.item!.name)).toBe("牛乳")
    })

    it("選んだ人が抜けていたら、先に参加した鍵待ちの人ではなく、鍵を持つ人に引き継ぐ", async () => {
      const { devices, groupId, key } = await encrypted.encrypted(3)
      const [owner, waiting, holder] = devices
      const gone = await fixture.user()
      await encrypted.openApp(holder, key)
      await joinedAt(groupId, waiting.userId, OLD)
      await deletions.request(owner.userId, [transfer(groupId, gone)])
      await deletions.execute(owner.userId)
      expect(await deletions.rolesOf(groupId)).toEqual({ [waiting.userId]: "member", [holder.userId]: "owner" })
    })

    it("申し込みの後に鍵を持つ最後の人になったら、何も消さずに 7 日延ばし、次は延ばさずに実行する", async () => {
      const { devices, groupId } = await encrypted.encrypted(2)
      const [owner, waiting] = devices
      await deletions.request(owner.userId, [transfer(groupId, waiting.userId)])
      // 長く掃除が動かなかった後（31 日目）でも、知らせずには実行しない
      const late = new Date(Date.now() + 24 * DAY)

      const executeAfter = new Date(late.getTime() + 7 * DAY)
      expect(await deletions.execute(owner.userId, late)).toEqual({
        status: "postponed", executeAfter, groups: [{ groupId, memberIds: [waiting.userId] }],
      })
      expect(await deletions.exists(owner.userId)).toBe(true)
      expect(await deletions.rolesOf(groupId)).toEqual({ [owner.userId]: "owner", [waiting.userId]: "member" })
      expect(await deletions.requestOf(owner.userId)).toMatchObject({ executeAfter, warnedGroupIds: [groupId] })

      expect(await deletions.execute(owner.userId, new Date(executeAfter.getTime() - 1))).toEqual({ status: "skipped" })
      expect(await deletions.execute(owner.userId, executeAfter)).toMatchObject({ status: "executed" })
      expect(await deletions.rolesOf(groupId)).toEqual({ [waiting.userId]: "owner" })
    })

    it("消すグループの鍵のことでは延びず、鍵が届いていてまだ開いていない人の足したものも、その人に残る", async () => {
      let ids!: Awaited<ReturnType<typeof fixture.rows>>
      const { devices, groupId, key } = await encrypted.encrypted(2, async (group, [, member]) => {
        ids = await fixture.rows(member.userId, group, "牛乳")
      })
      const [owner, member] = devices
      await deletions.request(owner.userId, [remove(groupId)])

      expect(await deletions.execute(owner.userId)).toMatchObject({ status: "executed" })

      expect(await deletions.groupOf(groupId)).toBeUndefined()
      const after = await deletions.read(ids)
      for (const row of Object.values(after)) {
        expect(row).toMatchObject({ userId: member.userId, groupId: null, deletedAt: null })
      }
      // 届いていた包みは残っていて、開くと読める
      const [wrap] = await db
        .select()
        .from(schema.e2eeGroupKeyWraps)
        .where(eq(schema.e2eeGroupKeyWraps.userId, member.userId))
      const opened = await openSealedGroupKey(member.identity, member.userId, key, wrap.sealed!)
      const cell = { table: "items", column: "name", rowId: ids.item } as const
      expect(await decryptValue(await importGroupValueKey(opened), cell, after.item!.name)).toBe("牛乳")
    })

    it("猶予の間に鍵を渡せば、延びずに実行され、渡された人は読めて書ける", async () => {
      const { GroupInviteService } = await import("@/modules/e2ee/application/services/GroupInviteService")
      const { DrizzleGroupInviteRepository } = await import("@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository")
      const { syncPushService } = await import("@/modules/sync/application/services/SyncPushService")
      const invites = new GroupInviteService({
        repository: new DrizzleGroupInviteRepository(db), sendMail: async () => "sent", hashEmail: (email) => email,
      })
      let ids!: Awaited<ReturnType<typeof fixture.rows>>
      const { devices, groupId, key } = await encrypted.encrypted(2, async (group, [owner]) => {
        ids = await fixture.rows(owner.userId, group, "牛乳")
      })
      const [owner, member] = devices
      // 鍵が届いていない人にする
      await db.delete(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.userId, member.userId))
      await deletions.request(owner.userId, [transfer(groupId, member.userId)])

      await invites.requestRekey(member.userId, { groupId, ...applicant(member) })
      const { publicKey } = member.identity
      await invites.approve(owner.userId, {
        ...(await accessOf(key)),
        userId: member.userId,
        publicKey,
        sealed: await sealGroupKey(key, { userId: member.userId, publicKey }),
        memberProof: await memberProof(key, member.userId, publicKey),
      })
      await encrypted.openApp(member, key)

      expect(await deletions.execute(owner.userId)).toMatchObject({ status: "executed" })
      const after = await deletions.read(ids)
      const cell = { table: "items", column: "name", rowId: ids.item } as const
      expect(await decryptValue(await importGroupValueKey(key), cell, after.item!.name)).toBe("牛乳")
      // 人が抜けた後は、残った人の端末が鍵を入れ替えてから書く（#300）
      const { next, input } = await rotation(key, member, [])
      await encrypted.keys.rotate(member.userId, input)
      const { results } = await syncPushService.push(
        member.userId,
        [
          {
            opId: crypto.randomUUID(), entity: "item", entityId: ids.item, type: "update",
            patch: { name: await groupValue(next, cell, "豆乳") }, clientTime: new Date().toISOString(),
          },
        ],
        4
      )
      expect(results[0]).toMatchObject({ status: "applied" })
    })
  })

  describe("失敗したとき", () => {
    it("利用者を消す所で失敗したら全部元のまま残り、次にやり直すと最後まで終わる", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const [kept, gone] = [await fixture.group(owner, member), await fixture.group(owner, member)]
      const [mine, others] = [await fixture.rows(owner, kept, "牛乳"), await fixture.rows(member, gone, "米")]
      const hash = await hashOf(owner)
      await db.insert(schema.loginEvents).values(login(owner, new Date()))
      await deletions.request(owner, [transfer(kept, member), remove(gone)])
      const snapshot = async () => ({
        mine: await deletions.read(mine),
        others: await deletions.read(others),
        roles: [await deletions.rolesOf(kept), await deletions.rolesOf(gone)],
        request: await deletions.requestOf(owner),
        logins: await db.select().from(schema.loginEvents).where(eq(schema.loginEvents.userId, owner)),
      })
      const before = await snapshot()

      await deletions.failingDelete(owner, async () => {
        await expect(deletions.execute(owner)).rejects.toThrow()
      })
      expect(await snapshot()).toEqual(before)
      expect(before.logins).toHaveLength(1)

      expect(await deletions.execute(owner)).toMatchObject({ status: "executed" })
      expect(await deletions.exists(owner)).toBe(false)
      expect(await deletions.rolesOf(kept)).toEqual({ [member]: "owner" })
      expect((await deletions.read(others)).item).toMatchObject({ userId: member, groupId: null })
      expect(await db.select().from(schema.loginEvents).where(eq(schema.loginEvents.emailHash, hash))).toHaveLength(1)
    })

    it.each(["items", "tags", "shopping_lists", "list_items"])(
      "%s の付け替えが漏れたら、最後の確かめで例外にし、ほかの人と共有している行を消さない",
      async (table) => {
        const [owner, member] = [await fixture.user(), await fixture.user()]
        const group = await fixture.group(owner, member)
        const ids = await fixture.rows(owner, group, "牛乳")
        await deletions.addListItem(owner, (await fixture.rows(member, group, "米")).list, group)
        const before = await deletions.read(ids)
        await deletions.request(owner)
        // この利用者の行の持ち主が替わらない（付け替えの漏れと同じ）ようにする
        const name = `keep_owner_${owner.replaceAll("-", "")}`
        await db.execute(
          drizzle.sql.raw(`
            CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.user_id := OLD.user_id; RETURN NEW; END $$;
            CREATE TRIGGER ${name} BEFORE UPDATE ON ${table} FOR EACH ROW
              WHEN (OLD.user_id = '${owner}') EXECUTE FUNCTION ${name}();`)
        )
        try {
          await expect(deletions.execute(owner)).rejects.toThrow("残っています")
        } finally {
          await db.execute(drizzle.sql.raw(`DROP TRIGGER ${name} ON ${table}; DROP FUNCTION ${name}();`))
        }
        expect(await deletions.read(ids)).toEqual(before)
        expect(await deletions.rolesOf(group)).toEqual({ [owner]: "owner", [member]: "member" })
      }
    )

    it("時間の上限を超えたら、消すグループの行も申し込みも元のまま戻し、次の回でやり直せる", async () => {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      const ids = await fixture.rows(member, group, "牛乳")
      const before = await deletions.read(ids)
      await deletions.request(owner, [remove(group)])

      // 上限を 0 にすると、必ず超える
      const limits = { ...SYNC_WRITE_LIMITS, totalMs: 0 }
      await expect(deletions.execute(owner, new Date(), limits)).rejects.toThrow("時間がかかりすぎた")
      expect(await deletions.exists(owner)).toBe(true)
      expect(await deletions.requestOf(owner)).toBeDefined()
      expect(await deletions.rolesOf(group)).toEqual({ [owner]: "owner", [member]: "member" })
      expect(await deletions.read(ids)).toEqual(before)

      expect(await deletions.execute(owner)).toMatchObject({ status: "executed" })
      const { item } = await deletions.read(ids)
      expect(item).toMatchObject({ groupId: null, userId: member })
      expect(item!.updatedAt.getTime()).toBeGreaterThan(OLD.getTime())
    })
  })

  it("users を参照する外部キーの一覧（増えたら、退会で消してよい行かを決めてから足す）", async () => {
    const rows = await db.execute<{ reference: string; rule: string }>(drizzle.sql`
      SELECT c.conrelid::regclass || '.' || a.attname AS reference, c.confdeltype::text AS rule
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass
      ORDER BY 1`)
    const byRule = (rule: string) => [...rows].filter((row) => row.rule === rule).map((row) => row.reference)
    // 行が残っていると退会が失敗する外部キー（ON DELETE の指定なし）は、1 つもない
    expect(byRule("a")).toEqual([])
    expect(byRule("n")).toEqual(["e2ee_group_keys.created_by"])
    expect(byRule("c")).toEqual(
      [
        "account_deletions.user_id",
        "auth_accounts.user_id",
        "auth_record_views.user_id",
        "auth_sessions.user_id",
        "dormant_purge_notices.user_id",
        "e2ee_group_key_wraps.user_id",
        "e2ee_identity_keys.user_id",
        "e2ee_key_sets.user_id",
        "e2ee_key_wraps.user_id",
        // 消す前に利用者から切り離す（#462）
        "email_changes.user_id",
        "group_email_invites.created_by",
        "group_join_requests.user_id",
        "group_members.user_id",
        "group_qr_invites.created_by",
        // ほかの人と共有している行は、消す前に持ち主を替える（assertNothingShared）
        "items.user_id",
        "list_items.user_id",
        // 消す前に利用者から切り離す
        "login_events.user_id",
        "mcp_tokens.user_id",
        "notifications.user_id",
        "passkeys.user_id",
        "shopping_lists.user_id",
        "tags.user_id",
      ]
    )
  })
})
