// @vitest-environment node
import { describe, expect, it } from "vitest"
import { httpStatusOf, isTrpcCode, serverErrorCode, trpcStatusOf } from "../trpcError"

const E2EE = "E2EE_GROUP_NOT_MEMBER"
const withData = (message: string, data: unknown) => Object.assign(new Error(message), { data })
const withStatus = (status: number) => Object.assign(new Error("Unexpected token <"), { meta: { response: { status } } })

/** サーバーの答えではない失敗 */
const NOT_ANSWERED: [string, unknown][] = [
  ["通信の失敗", new TypeError("Failed to fetch")],
  ["サーバーの符号と同じ message の、端末の中の失敗", new Error(E2EE)],
  ["data が null のエラー", withData(E2EE, null)],
  ["tRPC の形でない応答", withStatus(403)],
  ["null", null],
  ["undefined", undefined],
  ["文字列", E2EE],
]

describe("serverErrorCode", () => {
  it("サーバーが返したエラーは、message を符号として返す", () => {
    expect(serverErrorCode(withData(E2EE, { code: "FORBIDDEN", httpStatus: 403 }))).toBe(E2EE)
  })

  it("回数の制限は、message によらず TOO_MANY_REQUESTS にする", () => {
    expect(serverErrorCode(withData("しばらくしてからお試しください", { code: "TOO_MANY_REQUESTS" }))).toBe("TOO_MANY_REQUESTS")
  })

  it.each(NOT_ANSWERED)("%s は、サーバーが断ったとはみなさない", (_name, error) => {
    expect(serverErrorCode(error)).toBeNull()
  })
})

describe("isTrpcCode", () => {
  it("サーバーが返したエラーの種類で見分ける", () => {
    const error = withData(E2EE, { code: "FORBIDDEN" })
    expect(isTrpcCode(error, "FORBIDDEN")).toBe(true)
    expect(isTrpcCode(error, "CONFLICT")).toBe(false)
  })

  it.each(NOT_ANSWERED)("%s は、どの種類でもない", (_name, error) => {
    expect(isTrpcCode(error, "FORBIDDEN")).toBe(false)
  })
})

describe("httpStatusOf・trpcStatusOf", () => {
  it("tRPC の応答なら、どちらも data の状態を返す", () => {
    const error = Object.assign(withData(E2EE, { httpStatus: 409 }), withStatus(207))
    expect(httpStatusOf(error)).toBe(409)
    expect(trpcStatusOf(error)).toBe(409)
  })

  it("tRPC の形でない応答の状態は、httpStatusOf だけが返す", () => {
    expect(httpStatusOf(withStatus(413))).toBe(413)
    expect(trpcStatusOf(withStatus(413))).toBeUndefined()
  })

  it.each([new TypeError("Failed to fetch"), null, undefined, "error"])("応答のない失敗（%s）は undefined", (error) => {
    expect(httpStatusOf(error)).toBeUndefined()
    expect(trpcStatusOf(error)).toBeUndefined()
  })
})
