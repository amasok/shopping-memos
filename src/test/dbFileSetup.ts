import { afterAll, expect, inject } from "vitest"
import { DB_URL_VARIABLES, dropDatabase, withAdmin, withDatabase } from "./dbFiles"

/**
 * *.db.test.ts の 1 ファイルごとに、migration 済みの DB を写した専用の DB を用意し、終わったら消す（#386）。
 * テストのファイルより先に動くので、ファイルの中の process.env.DB_TEST_URL は、もう専用の DB を指している
 */
const target = inject("dbTest")

if (target) {
  // ほかのテストが写す元につなぐと写せなくなるので、いったん全部外す
  for (const name of DB_URL_VARIABLES) delete process.env[name]

  if (expect.getState().testPath?.endsWith(".db.test.ts")) {
    const database = `${target.prefix}${crypto.randomUUID().slice(0, 8)}`
    await withAdmin(target.baseUrl, (sql) => sql.unsafe(`CREATE DATABASE "${database}" TEMPLATE "${target.template}"`))
    for (const name of target.variables) process.env[name] = withDatabase(target.baseUrl, database)
    // 先に登録した afterAll は後に動くので、テストの後始末が終わってから消える
    afterAll(() => withAdmin(target.baseUrl, (sql) => dropDatabase(sql, target, database)), 60_000)
  }
}
