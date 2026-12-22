// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/** 利用者の ID での通知（#299）を実 DB で確かめる。DB_TEST_URL があるときだけ流す（npm run test:db） */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const sendNotice = vi.hoisted(() => vi.fn(async () => {}))
const tasks = vi.hoisted(() => [] as Promise<unknown>[])
vi.mock("next/server", () => ({ after: (task: Promise<unknown>) => void tasks.push(task) }))
vi.mock("../email", async (orig) => ({
  ...(await orig<typeof import("../email")>()),
  createEmailSender: () => ({ sendOtp: vi.fn(), sendNotice }),
}))

describe.skipIf(!TEST_DB_URL)("利用者の ID での通知（実 DB）", () => {
  const userId = crypto.randomUUID()
  const email = `${userId}@example.com`
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    await db.insert(schema.users).values(withEmailHash({ id: userId, email }))
  })

  afterAll(async () => {
    if (db) await db.delete(schema.users).where(drizzle.eq(schema.users.id, userId))
  })

  it("その利用者のアドレスに送る。いない利用者には送らない", async () => {
    const { notifyUserById } = await import("../notifyUserById")
    await notifyUserById(userId, "通知", { kind: "e2ee-recovery-replaced" })
    await notifyUserById(crypto.randomUUID(), "通知", { kind: "e2ee-recovery-replaced" })
    await Promise.all(tasks)
    expect(sendNotice).toHaveBeenCalledExactlyOnceWith({ to: email, notice: { kind: "e2ee-recovery-replaced" } })
  })
})
