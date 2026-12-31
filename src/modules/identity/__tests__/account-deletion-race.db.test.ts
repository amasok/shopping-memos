// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  deriveQrLookupValue,
  generateGroupKey,
  generateQrSecret,
  hashSecretValue,
  memberProof,
  wrapForQr,
  wrapForSelf,
} from "@/modules/e2ee/domain/crypto"
import type { createAccountDeletions } from "@/test/accountDeletionDb"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture, groupE1, groupKeyIdOf, type KeyState } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { accessOf, applicant, distribution, groupValue, type TestDevice } from "@/test/groupKeyDevice"
import type { GroupChoice } from "@/shared/schemas/accountDeletion"

/**
 * 退会の実行（#360 の段階 2）と、ほかの操作が重なったときのことを、複数の接続の実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const ROUNDS = 10
const SCHEMA_VERSION = 4

const transfer = (groupId: string, successorId: string): GroupChoice => ({ groupId, action: "transfer", successorId })
const remove = (groupId: string): GroupChoice => ({ groupId, action: "delete" })

describe.skipIf(!TEST_DB_URL)("退会の実行と同時の操作（実 DB、複数の接続）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let fixture: ReturnType<typeof createE2eeFixture>
  let deletions: ReturnType<typeof createAccountDeletions>
  // アプリの db は別の接続なので、deletions とは本当に同時に動く
  let groups: import("../infrastructure/repositories/DrizzleGroupRepository").DrizzleGroupRepository
  let pushService: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  let mergeService: typeof import("@/modules/sync/application/services/DataMergeService").dataMergeService

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    fixture = createE2eeFixture(db)
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(db)
    groups = (await import("../infrastructure/repositories/DrizzleGroupRepository")).groupRepository
    pushService = (await import("@/modules/sync/application/services/SyncPushService")).syncPushService
    mergeService = (await import("@/modules/sync/application/services/DataMergeService")).dataMergeService
  })

  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
  const eq = (...args: Parameters<typeof drizzle.eq>) => drizzle.eq(...args)

  /** work を流したトランザクションを、release を呼ぶまで開いておく */
  async function hold(work: (tx: Tx) => Promise<unknown>) {
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let started = () => {}
    const ready = new Promise<void>((resolve) => (started = resolve))
    const done = db.transaction(async (tx) => {
      await work(tx)
      started()
      await held
    })
    await Promise.race([ready, done])
    return { finish: () => (release(), done) }
  }

  /** 開いたトランザクションが終わるまで、実行が待つことを確かめてから、終わらせて結果を返す */
  async function executeBehind(userId: string, held: Awaited<ReturnType<typeof hold>>) {
    let settled = false
    const running = deletions.execute(userId).finally(() => (settled = true))
    await waitUntilBlocked(running)
    expect(settled).toBe(false)
    await held.finish()
    return running
  }

  const memberRow = (groupId: string, userId: string, role = "member") => ({ id: crypto.randomUUID(), groupId, userId, role })
  const newGroup = (id: string) => ({ id, name: "家族" })
  const operationsOf = (userId: string) =>
    db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, userId))

  it("2 つのプロセスが同時に実行しても、消すのは 1 回だけ", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      await deletions.request(owner)
      const results = await Promise.all([deletions.execute(owner), deletions.execute(owner)])
      expect(results.map((result) => result.status).sort()).toEqual(["executed", "skipped"])
      expect(await deletions.rolesOf(group)).toEqual({ [member]: "owner" })
    }
  })

  it("取り消しと重なっても、全部残るか全部消えるかのどちらかになる", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      const ids = await fixture.rows(owner, group, "牛乳")
      await deletions.request(owner)
      const cancel = async () =>
        db.delete(schema.accountDeletions).where(eq(schema.accountDeletions.userId, owner)).returning()
      const [result, cancelled] = await Promise.all([deletions.execute(owner), cancel()])
      const executed = result.status === "executed"
      expect(cancelled).toHaveLength(executed ? 0 : 1)
      expect(await deletions.exists(owner)).toBe(!executed)
      expect(await deletions.rolesOf(group)).toEqual(executed ? { [member]: "owner" } : { [owner]: "owner", [member]: "member" })
      expect((await deletions.read(ids)).item).toMatchObject({ userId: executed ? member : owner, groupId: group })
    }
  })

  it("取り消しが先なら、実行は待たずに何もしない", async () => {
    const user = await fixture.user()
    await deletions.request(user)
    const held = await hold((tx) => tx.delete(schema.accountDeletions).where(eq(schema.accountDeletions.userId, user)))
    expect(await deletions.execute(user)).toEqual({ status: "skipped" })
    await held.finish()
    expect(await deletions.exists(user)).toBe(true)
  })

  it("同じグループの 2 人が同時に退会しても、行は残る人のものになり、オーナーが 1 人いる", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [owner, member, rest] = [await fixture.user("ready"), await fixture.user(), await fixture.user("migrated")]
      const group = await fixture.group(owner, member, rest)
      const rows = [
        await fixture.rows(owner, group, "牛乳"),
        await fixture.rows(member, group, "卵"),
        await fixture.rows(rest, group, "米"),
      ]
      const crossed = [
        await deletions.addListItem(owner, rows[1].list, group),
        await deletions.addListItem(member, rows[0].list, group),
      ]
      await deletions.request(owner, [transfer(group, member)])
      await deletions.request(member)

      const results = await Promise.all([deletions.execute(owner), deletions.execute(member)])

      expect(results.map((result) => result.status)).toEqual(["executed", "executed"])
      expect(await deletions.rolesOf(group)).toEqual({ [rest]: "owner" })
      for (const ids of rows) {
        for (const row of Object.values(await deletions.read(ids))) expect(row).toMatchObject({ userId: rest, groupId: group })
      }
      for (const id of crossed) expect(await deletions.listItem(id)).toMatchObject({ userId: rest })
    }
  })

  it("2 人だけのグループの 2 人が同時に退会すると、グループも消える", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [owner, member] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member)
      const ids = await fixture.rows(member, group, "牛乳")
      await deletions.request(owner)
      await deletions.request(member)
      const results = await Promise.all([deletions.execute(owner), deletions.execute(member)])
      expect(results.map((result) => result.status)).toEqual(["executed", "executed"])
      expect(await deletions.groupOf(group)).toBeUndefined()
      expect((await deletions.read(ids)).item).toBeUndefined()
    }
  })

  it("暗号化したグループで鍵を持つ 2 人が同時に退会すると、後の人は最後の人として延期になる", async () => {
    const groupsWithKeys = createEncryptedGroups(db, fixture)
    for (let i = 0; i < 5; i++) {
      const { devices, groupId, key } = await groupsWithKeys.encrypted(3)
      const [owner, holder, waiting] = devices.map((device) => device.userId)
      await groupsWithKeys.openApp(devices[1], key)
      await deletions.request(owner)
      await deletions.request(holder)
      const results = await Promise.all([deletions.execute(owner), deletions.execute(holder)])
      expect(results.map((result) => result.status).sort()).toEqual(["executed", "postponed"])
      const left = results[0].status === "postponed" ? owner : holder
      expect(await deletions.requestOf(left)).toMatchObject({ warnedGroupIds: [groupId] })
      expect(await deletions.rolesOf(groupId)).toEqual({ [left]: "owner", [waiting]: "member" })
    }
  })

  describe("グループの作成・参加", () => {
    /** 鍵を付けて、最初から暗号化したグループを作る */
    async function createGroup(device: TestDevice): Promise<{ id: string; create: () => Promise<unknown> }> {
      const { EncryptedGroupService } = await import("../application/services/EncryptedGroupService")
      const key = generateGroupKey(crypto.randomUUID(), 1)
      const { accessHash, self } = await distribution(key, device, [])
      const name = await groupValue(key, { table: "groups", column: "name", rowId: key.groupId }, "家族")
      const encryption = { groupId: key.groupId, identityProof: device.identity.proof, keyId: key.keyId, accessHash, self }
      const service = new EncryptedGroupService({ repository: groups })
      return { id: key.groupId, create: () => service.create(device.userId, name, encryption) }
    }

    it("グループを作るのが先なら、そのグループも一緒に消える", async () => {
      const user = await fixture.user()
      await deletions.request(user)
      const groupId = crypto.randomUUID()
      const held = await hold(async (tx) => {
        await tx.insert(schema.groups).values(newGroup(groupId))
        await tx.insert(schema.groupMembers).values(memberRow(groupId, user, "owner"))
      })
      expect(await executeBehind(user, held)).toMatchObject({ status: "executed" })
      expect(await deletions.groupOf(groupId)).toBeUndefined()
    })

    // Scenario: 実行と重なって作ったグループが、だれも入れないまま残らない
    it("グループの作成と重なっても、だれも入れないグループは残らない", async () => {
      const devices = createEncryptedGroups(db, fixture)
      for (let i = 0; i < ROUNDS; i++) {
        const device = await devices.device()
        const { id, create } = await createGroup(device)
        await deletions.request(device.userId)
        const [result] = await Promise.allSettled([deletions.execute(device.userId), create()])
        expect(result).toMatchObject({ status: "fulfilled", value: { status: "executed" } })
        expect(await deletions.groupOf(id)).toBeUndefined()
        await db.delete(schema.e2eeGroupKeys).where(eq(schema.e2eeGroupKeys.groupId, id))
      }
    })

    it("重なりの対照: 退会がなければ、同じ入力でグループができる", async () => {
      const device = await createEncryptedGroups(db, fixture).device()
      const { id, create } = await createGroup(device)
      await create()
      expect(await deletions.rolesOf(id)).toEqual({ [device.userId]: "owner" })
      await db.delete(schema.groups).where(eq(schema.groups.id, id))
      await db.delete(schema.e2eeGroupKeys).where(eq(schema.e2eeGroupKeys.groupId, id))
    })

    it("本人が参加するのが先なら、入ったグループから抜けて、グループは残る", async () => {
      const [owner, user] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner)
      await deletions.request(user)
      const held = await hold(async (tx) => {
        await tx.execute(drizzle.sql`SELECT id FROM groups WHERE id = ${group} FOR UPDATE`)
        await tx.insert(schema.groupMembers).values(memberRow(group, user))
      })
      expect(await executeBehind(user, held)).toMatchObject({ status: "executed" })
      expect(await deletions.rolesOf(group)).toEqual({ [owner]: "owner" })
    })

    it("1 人のグループにほかの人が参加するのが先なら、グループは消えずに引き継がれる", async () => {
      const [owner, joining] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner)
      const ids = await fixture.rows(owner, group, "牛乳")
      await deletions.request(owner)
      const held = await hold(async (tx) => {
        await tx.execute(drizzle.sql`SELECT id FROM groups WHERE id = ${group} FOR UPDATE`)
        await tx.insert(schema.groupMembers).values(memberRow(group, joining))
        await tx
          .insert(schema.e2eeGroupKeyWraps)
          .values({ keyId: groupKeyIdOf(group), userId: joining, selfWrapped: "w1.x", memberProof: "x" })
      })
      expect(await executeBehind(owner, held)).toMatchObject({ status: "executed" })
      expect(await deletions.rolesOf(group)).toEqual({ [joining]: "owner" })
      expect((await deletions.read(ids)).item).toMatchObject({ userId: joining, groupId: group })
    })

    it("QR コードでの参加と重なっても、参加できたグループは残り、できなければ消えている", async () => {
      const { GroupQrService } = await import("@/modules/e2ee/application/services/GroupQrService")
      const { DrizzleGroupInviteRepository } = await import("@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository")
      const qr = new GroupQrService({ repository: new DrizzleGroupInviteRepository(db) })
      const encrypted = createEncryptedGroups(db, fixture)
      for (let i = 0; i < ROUNDS; i++) {
        const { devices, groupId, key } = await encrypted.encrypted(1)
        const [owner, joining] = [devices[0].userId, await encrypted.device()]
        const secret = generateQrSecret()
        const lookupValue = await deriveQrLookupValue(secret)
        await qr.create(owner, {
          ...(await accessOf(key)),
          lookupHash: await hashSecretValue(lookupValue),
          wrapped: await wrapForQr(secret, key),
        })
        const input = {
          lookupValue,
          ...applicant(joining),
          selfWrapped: await wrapForSelf(joining.dataKey, joining.userId, key),
          memberProof: await memberProof(key, joining.userId, joining.identity.publicKey),
        }
        await deletions.request(owner)
        const [result, joined] = await Promise.allSettled([deletions.execute(owner), qr.join(joining.userId, input)])
        expect(result).toMatchObject({ status: "fulfilled", value: { status: "executed" } })
        if (joined.status === "fulfilled") {
          expect(await deletions.rolesOf(groupId)).toEqual({ [joining.userId]: "owner" })
        } else {
          expect(joined.reason).toMatchObject({ message: "E2EE_GROUP_QR_INVALID" })
          expect(await deletions.groupOf(groupId)).toBeUndefined()
        }
      }
    })
  })

  describe("メンバーを外すのと重なったとき", () => {
    it("引き継いだ人を外そうとしても断り、オーナーのいないグループを残さない", async () => {
      const { GroupOwnerRemovalError } = await import("../domain/errors")
      const [owner, member, rest] = [await fixture.user(), await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, member, rest)
      await deletions.request(owner, [transfer(group, member)])
      await deletions.execute(owner)
      // 呼ぶ側は、引き継ぐ前の役割（member）を見て呼んでいる
      await expect(groups.removeMember(group, member, owner)).rejects.toBeInstanceOf(GroupOwnerRemovalError)
      expect(await deletions.rolesOf(group)).toEqual({ [member]: "owner", [rest]: "member" })
    })

    it("引き継ぐ相手が抜けるのと重なっても、残った人の中にオーナーがいる", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const [owner, member, rest] = [await fixture.user(), await fixture.user(), await fixture.user()]
        const group = await fixture.group(owner, member, rest)
        await deletions.request(owner, [transfer(group, member)])
        const [result] = await Promise.allSettled([deletions.execute(owner), groups.removeMember(group, member, member)])
        expect(result).toMatchObject({ status: "fulfilled", value: { status: "executed" } })
        const roles = await deletions.rolesOf(group)
        expect(Object.values(roles).filter((role) => role === "owner")).toHaveLength(1)
      }
    })
  })

  describe("本人の書き込みとの重なり", () => {
    const pushed = (userId: string, groupId: string | null = null) => {
      const entityId = crypto.randomUUID()
      const patch = groupId ? { name: groupE1(groupId), groupId } : { name: "牛乳" }
      const operation = {
        opId: crypto.randomUUID(), entity: "item" as const, entityId, type: "create" as const,
        patch, clientTime: new Date().toISOString(),
      }
      return pushService.push(userId, [operation], SCHEMA_VERSION)
    }
    const merged = (userId: string) => {
      const item = {
        id: crypto.randomUUID(), name: "牛乳", quantity: 1, tagIds: [], checked: false,
        createdAt: new Date(), updatedAt: new Date(),
      }
      const data = { items: [item], tags: [], lists: [], listItems: [], history: [] } as never
      return mergeService.merge(userId, data, undefined, SCHEMA_VERSION)
    }

    it.each([
      ["鍵の組がない人の push", "noKeys", pushed],
      ["鍵の組がある人の push", "ready", pushed],
      ["鍵の組がない人の merge", "noKeys", merged],
      ["鍵の組がある人の merge", "ready", merged],
    ] as [string, KeyState, (userId: string) => Promise<unknown>][])(
      "実行が先なら、%s は専用のエラーになり、記録も行も残らない",
      async (_name, state, write) => {
        const { DepartedUserError } = await import("@/infrastructure/db/errors")
        const user = await fixture.user(state)
        await deletions.request(user)
        // 書き込みが、消えかけている利用者のロックを待つ所を作る
        const { lockOutWrites } = await import("@/modules/e2ee/infrastructure/DrizzleKeySetRepository")
        const held = await hold(async (tx) => {
          await lockOutWrites(tx, user)
          await tx.delete(schema.users).where(eq(schema.users.id, user))
        })
        let settled = false
        const writing = write(user).finally(() => (settled = true))
        const refused = expect(writing).rejects.toBeInstanceOf(DepartedUserError)
        await waitUntilBlocked(writing)
        expect(settled).toBe(false)
        await held.finish()
        await refused
        expect(await operationsOf(user)).toEqual([])
        expect(await db.select().from(schema.items).where(eq(schema.items.userId, user))).toEqual([])
      }
    )

    it.each(["noKeys", "ready"] as const)("push と本物の実行が重なっても、記録は残らない（%s）", async (state) => {
      for (let i = 0; i < ROUNDS; i++) {
        const [user, other] = [await fixture.user(state), await fixture.user()]
        const group = await fixture.group(user, other)
        await deletions.request(user)
        const [result] = await Promise.allSettled([deletions.execute(user), pushed(user, group)])
        expect(result).toMatchObject({ status: "fulfilled", value: { status: "executed" } })
        expect(await operationsOf(user)).toEqual([])
        // 先に入った商品は、グループに残って引き継いだ人のものになる
        const rows = await db.select().from(schema.items).where(eq(schema.items.groupId, group))
        for (const row of rows) expect(row.userId).toBe(other)
      }
    })

    it("実行がロックを待つ間に鍵の準備が終わっても、新しい鍵の組での書き込みを待ち、記録は残らない", async () => {
      const { lockKeySetForWrite } = await import("@/modules/e2ee/infrastructure/DrizzleKeySetRepository")
      const [owner, user] = [await fixture.user(), await fixture.user()]
      const group = await fixture.group(owner, user)
      await deletions.request(user)
      // 鍵の組のロックの後、グループの行で止める
      const held = await hold((tx) => tx.execute(drizzle.sql`SELECT id FROM groups WHERE id = ${group} FOR UPDATE`))
      const running = deletions.execute(user)
      await waitUntilBlocked(running)
      await db.insert(schema.e2eeKeySets).values({ userId: user, authKeyHash: "h" })
      const entry = { id: crypto.randomUUID(), userId: user, entity: "item", entityId: "x", operation: "update", payload: "{}" }
      const writing = await hold(async (tx) => {
        await lockKeySetForWrite(tx, user)
        await tx.insert(schema.syncOperations).values(entry)
      })
      await held.finish()
      // グループの行は放したので、待つ相手は新しい鍵の組での書き込みだけ
      await waitUntilBlocked(running)
      await writing.finish()
      expect(await running).toMatchObject({ status: "executed" })
      expect(await operationsOf(user)).toEqual([])
    })

    it("消すグループへのほかの人の push と重なっても、その人の商品は消えない", async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const [owner, member] = [await fixture.user(), await fixture.user()]
        const group = await fixture.group(owner, member)
        await deletions.request(owner, [remove(group)])
        const [result, push] = await Promise.all([deletions.execute(owner), pushed(member, group)])
        expect(result.status).toBe("executed")
        const rows = await db.select().from(schema.items).where(eq(schema.items.userId, member))
        // 先に入れば個人の行になり、後なら消えたグループとして断られる
        if (push.results[0].status === "applied") expect(rows).toMatchObject([{ groupId: null, name: groupE1(group) }])
        else expect(rows).toEqual([])
      }
    })
  })

  it("実行の途中で関係するグループが増え続けたら、5 回であきらめて何も消さない", async () => {
    const user = await fixture.user()
    await deletions.request(user)
    // 読んだ後にグループが増えるのを、トランザクションの最初の文のたびに別の接続から足して作る
    let attempts = 0
    const added: string[] = []
    const racing = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "transaction") return Reflect.get(target, key, receiver)
        return (work: (tx: Tx) => Promise<unknown>) =>
          target.transaction((tx) => {
            attempts++
            let locks = 0
            const watched = new Proxy(tx, {
              get(inner, name) {
                const value = Reflect.get(inner, name, inner)
                if (name !== "execute") return typeof value === "function" ? value.bind(inner) : value
                return async (query: never) => {
                  // 1 回目は statement_timeout。2 回目（鍵の組のロック）の時点で、グループはもう読み終えている
                  if (++locks === 2) added.push(await fixture.group(user))
                  return inner.execute(query)
                }
              },
            })
            return work(watched)
          })
      },
    })
    const { executeAccountDeletion } = await import("../infrastructure/accountDeletionExecution")
    const options = { now: new Date(), environment: deletions.environment }
    await expect(executeAccountDeletion(racing, user, options)).rejects.toThrow("続けて増えた")
    expect(attempts).toBe(5)
    expect(await deletions.exists(user)).toBe(true)
    expect(await deletions.requestOf(user)).toBeDefined()
    for (const id of added) expect(await deletions.rolesOf(id)).toEqual({ [user]: "owner" })
    // 増えなくなれば、次は終わる
    expect(await deletions.execute(user)).toMatchObject({ status: "executed" })
  })
})
