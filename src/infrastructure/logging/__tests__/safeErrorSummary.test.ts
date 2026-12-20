import { describe, expect, it } from "vitest"
import { DrizzleQueryError } from "drizzle-orm"
import { errorKind, hasDbError, safeErrorSummary } from "../safeErrorSummary"

function pgError(message: string, code: string) {
  return Object.assign(new Error(message), { name: "PostgresError", code, detail: "Key (name)=(牛乳) already exists." })
}

describe("safeErrorSummary", () => {
  it("Drizzle のクエリのエラーは、種類と SQLSTATE だけを返し、SQL・params・PostgreSQL のメッセージを出さない", () => {
    const error = new DrizzleQueryError(
      'update "items" set "name" = $1 where "id" = $2',
      ["牛乳", "secret@example.com"],
      pgError('invalid input syntax for type integer: "牛乳"', "22P02")
    )
    const summary = safeErrorSummary(error)
    expect(summary).toBe("DrizzleQueryError/PostgresError (22P02)")
    expect(summary).not.toContain("牛乳")
    expect(summary).not.toContain("secret@example.com")
    expect(hasDbError(error)).toBe(true)
  })

  it("tRPC のエラーが DB のエラーを包んでいても、メッセージを出さない", () => {
    const db = new DrizzleQueryError("select 1", ["牛乳"])
    const trpc = Object.assign(new Error(db.message), { name: "TRPCError", code: "INTERNAL_SERVER_ERROR", cause: db })
    const summary = safeErrorSummary(trpc)
    expect(summary).toBe("TRPCError/DrizzleQueryError")
    expect(summary).not.toContain("牛乳")
  })

  it("PostgreSQL のエラーだけでも、メッセージを出さない", () => {
    expect(safeErrorSummary(pgError('duplicate key value "牛乳"', "23505"))).toBe("PostgresError (23505)")
  })

  it("DB のエラーを含まなければ、いちばん外のメッセージも返す", () => {
    expect(safeErrorSummary(new TypeError("x is not a function"))).toBe("TypeError: x is not a function")
    const trpc = Object.assign(new Error("グループが見つかりません"), { name: "TRPCError", code: "NOT_FOUND" })
    expect(safeErrorSummary(trpc)).toBe("TRPCError: グループが見つかりません")
  })

  it("Error でない値も種類だけを返す", () => {
    expect(errorKind("牛乳")).toBe("string")
    expect(errorKind({ name: "Weird", code: "牛乳" })).toBe("Weird")
    expect(safeErrorSummary(undefined)).toBe("")
  })

  it("SQLSTATE の形でない code は出さない", () => {
    expect(errorKind(Object.assign(new Error("x"), { code: "牛乳-secret" }))).toBe("Error")
  })
})
