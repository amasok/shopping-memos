import { randomBytes } from "node:crypto"
import type { TestProject } from "vitest/node"
import { dropDatabase, resolveDbTestTarget, withAdmin, type DbTestTarget } from "./dbFiles"

declare module "vitest" {
  interface ProvidedContext {
    dbTest?: DbTestTarget
  }
}

/** DB の環境変数がなければ何もしない。あれば、ファイルごとに写す元を渡し、最後に消し残りを消す（#386） */
export default function setup(project: TestProject): (() => Promise<void>) | undefined {
  const target = resolveDbTestTarget(process.env, randomBytes(4).toString("hex"))
  if (!target) return undefined
  project.provide("dbTest", target)
  return async () => {
    await withAdmin(target.baseUrl, async (sql) => {
      // ふつうはファイルの終わりに消えている。途中で落ちたワーカーの分だけが残る
      const left = await sql<{ datname: string }[]>`
        SELECT datname FROM pg_database WHERE starts_with(datname, ${target.prefix})`
      for (const { datname } of left) await dropDatabase(sql, target, datname)
    })
  }
}
