// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { createAccountDeletions } from "@/test/accountDeletionDb"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createMcpGroups } from "@/test/mcpGroups"
import { createNotices } from "@/test/noticesDb"

/**
 * エージェントが書く前にお知らせを残すトランザクション（#428）が、グループの削除・退会の実行と重なっても、
 * 向き合って待たないことを、複数の接続の実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

describe.skipIf(!TEST_DB_URL)("お知らせを残すのと、グループの削除・退会の重なり（実 DB、複数の接続）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let fixture: ReturnType<typeof createE2eeFixture>
  let groups: ReturnType<typeof createMcpGroups>
  let notices: ReturnType<typeof createNotices>
  let deletions: ReturnType<typeof createAccountDeletions>
  // アプリの db は別の接続なので、お知らせを残すのとは本当に同時に動く
  let repository: import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository").DrizzleGroupRepository
  let noteMcpWrite: typeof import("../infrastructure/writeNotice").noteMcpWrite

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    client = postgres(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    fixture = createE2eeFixture(db)
    groups = createMcpGroups(db, fixture)
    notices = createNotices(db)
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(db)
    repository = (await import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository")).groupRepository
    noteMcpWrite = (await import("../infrastructure/writeNotice")).noteMcpWrite
  })

  afterAll(async () => {
    await groups?.cleanup()
    await fixture?.cleanup()
    await client?.end()
  })

  /** 2 人のグループ。2 人目のエージェントが商品を足す前の、お知らせを残す処理を付ける */
  async function home() {
    const scopes = ["read", "write", "groups"]
    const [owner, partner] = [await groups.member(scopes), await groups.member(scopes)]
    const { groupId, key } = await groups.usableGroup("わが家", owner, partner)
    // 申し込みを置くのも users の行を待つので、重ねる前に済ませておく（グループの削除には関わらない）
    await deletions.request(partner.userId)
    const note = () =>
      noteMcpWrite(db, partner, { kind: "mcp_items_added", itemCount: 1, groupId, groupKeyId: key.keyId })
    return { owner, partner, groupId, note }
  }
  type Home = Awaited<ReturnType<typeof home>>

  /**
   * userId の users の行を押さえて first を途中で止め、second もロックを待つまで進めてから、放して両方の結果を返す。
   * first はグループの行を持ったまま users を待ち、second はそのグループの行を待つ
   */
  async function overlap<A, B>(userId: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
    let both: Promise<[A, B]> | undefined
    await db.transaction(async (tx) => {
      await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId)).for("update")
      const started = first()
      started.catch(() => {})
      await waitUntilBlocked(started)
      const next = second()
      both = Promise.all([started, next])
      both.catch(() => {})
      await waitUntilBlocked([started, next])
    })
    return both!
  }

  const events: [string, (home: Home) => Promise<unknown>, (home: Home) => Promise<void>][] = [
    [
      "グループの削除",
      ({ groupId }) => repository.delete(groupId, { confirmDataLoss: true }),
      async ({ groupId }) => expect(await deletions.groupOf(groupId)).toBeUndefined(),
    ],
    [
      "エージェントの持ち主の退会",
      async ({ partner }) => expect(await deletions.execute(partner.userId)).toMatchObject({ status: "executed" }),
      async ({ owner, partner, groupId }) => {
        expect(await deletions.exists(partner.userId)).toBe(false)
        expect(await deletions.rolesOf(groupId)).toEqual({ [owner.userId]: "owner" })
      },
    ],
  ]

  it.each(events)("お知らせが先なら、残してから、%sも終わる", async (_, act, expectDone) => {
    const made = await home()
    const [refused] = await overlap(made.partner.userId, made.note, () => act(made))
    expect(refused).toBeNull()
    await expectDone(made)
    expect(await notices.kindsOf(made.owner.userId)).toContain("group_agent_items_added")
  })

  it.each(events)("%sが先なら、終わるのを待ってから断り、だれにも残さない", async (_, act, expectDone) => {
    const made = await home()
    const [, refused] = await overlap(made.partner.userId, () => act(made), made.note)
    expect(refused).toBe("group_unavailable")
    await expectDone(made)
    for (const { userId } of [made.owner, made.partner]) {
      expect(await notices.kindsOf(userId)).not.toContain("group_agent_items_added")
    }
  })
})
