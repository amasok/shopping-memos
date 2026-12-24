// @vitest-environment node
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest"
import { waitUntilBlocked } from "../dbRace"
import { withDatabase } from "../dbFiles"

/**
 * ファイルごとの DB と、ロック待ちを待つ関数（#386）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

describe.skipIf(!TEST_DB_URL)("実 DB のテストの仕組み", () => {
  let sql: import("postgres").Sql
  let connect: (url: string) => import("postgres").Sql

  beforeAll(async () => {
    const { default: postgres } = await import("postgres")
    connect = (url) => postgres(url, { max: 5, onnotice: () => {} })
    sql = connect(TEST_DB_URL!)
  })
  afterAll(async () => {
    await sql?.end()
  })

  it("どの変数もこのファイル専用の DB を指し、migration が当たっていて、写す元にはだれもつながっていない", async () => {
    const target = inject("dbTest")!
    const [{ name }] = await sql<{ name: string }[]>`SELECT current_database() AS name`
    expect(name.startsWith(target.prefix)).toBe(true)
    for (const variable of target.variables) expect(process.env[variable]).toBe(TEST_DB_URL)
    expect(await sql`SELECT id FROM users`).toEqual([])
    expect(await sql`SELECT pid FROM pg_stat_activity WHERE datname = ${target.template}`).toEqual([])
  })

  /** LOCK をつかんだまま work を流す */
  const holding = (db: import("postgres").Sql, work: () => Promise<void>) =>
    db.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(386)`
      await work()
    })
  const lock = async (db = sql) => void (await db`SELECT pg_advisory_xact_lock(386)`)

  it("渡した全部がロックを待つと戻る", async () => {
    let works: Promise<void>[] = []
    await holding(sql, async () => {
      works = [lock(), lock()]
      await waitUntilBlocked(works)
    })
    await Promise.all(works)
  })

  it("待たずに終わった処理があれば、期限を待たずに失敗する", async () => {
    await holding(sql, async () => {
      const blocked = lock()
      await expect(waitUntilBlocked([blocked, Promise.resolve()])).rejects.toThrow("待たずに終わりました（1 / 2 件）")
      await expect(waitUntilBlocked(Promise.reject(new Error("x")))).rejects.toThrow("待たずに終わりました")
    })
  })

  it("ほかの DB の接続が待っていても数えず、期限を過ぎたら本数を出して失敗する", async () => {
    const other = connect(withDatabase(TEST_DB_URL!, "postgres"))
    let waiting: Promise<void> | undefined
    try {
      await holding(other, async () => {
        waiting = lock(other)
        await waitUntilBlocked(waiting, { url: withDatabase(TEST_DB_URL!, "postgres") })
        await expect(waitUntilBlocked(new Promise(() => {}), { timeoutMs: 50 })).rejects.toThrow("接続が 0 本です（1 本になるはず）")
      })
      await waiting
    } finally {
      await other.end()
    }
  })
})
