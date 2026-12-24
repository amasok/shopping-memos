// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { dropDatabase, resolveDbTestTarget, withDatabase } from "../dbFiles"

const URL_OF = (host: string, rest = "/shopping_memos_test") => `postgresql://postgres:secret-pw@${host}${rest}`
const LOCAL = URL_OF("127.0.0.1:5432")

describe("実 DB のテストの、写す元の DB", () => {
  it("DB の環境変数がなければ、DATABASE_URL があっても何もしない", () => {
    expect(resolveDbTestTarget({}, "ab12")).toBeNull()
    expect(resolveDbTestTarget({ DB_TEST_URL: "", DATABASE_URL: URL_OF("db.example.com") }, "ab12")).toBeNull()
  })

  it("この回の番号の入った名前を使い、渡されていないテスト用の変数は増やさない", () => {
    expect(resolveDbTestTarget({ DB_TEST_URL: LOCAL }, "ab12")).toEqual({
      baseUrl: LOCAL,
      template: "shopping_memos_test",
      prefix: "shopping_memos_test_fab12_",
      variables: ["DB_TEST_URL", "DATABASE_URL"],
    })
    expect(resolveDbTestTarget({ OWNERSHIP_DB_TEST_URL: LOCAL }, "ab12")?.variables).toEqual([
      "OWNERSHIP_DB_TEST_URL",
      "DATABASE_URL",
    ])
  })

  it("長い DB 名でも、足した番号が PostgreSQL の 63 バイトで切れない", () => {
    const target = resolveDbTestTarget({ DB_TEST_URL: URL_OF("localhost", `/${"a".repeat(63)}`) }, "0123abcd")!
    expect(`${target.prefix}01234567`.length).toBeLessThanOrEqual(63)
    expect(target.prefix).toMatch(/_f0123abcd_$/)
  })

  it.each(["DB_TEST_URL", "OWNERSHIP_DB_TEST_URL"])("%s が localhost 以外なら断り、URL をエラーに出さない", (name) => {
    for (const host of ["db.example.com", "localhost.example.com", "127.0.0.1.example.com"]) {
      const run = () => resolveDbTestTarget({ DB_TEST_URL: LOCAL, [name]: URL_OF(host) }, "ab12")
      expect(run).toThrow("localhost / 127.0.0.1")
      expect(run).not.toThrow("secret-pw")
    }
    expect(() => resolveDbTestTarget({ [name]: "secret-pw" }, "ab12")).toThrow("形が正しくありません")
  })

  it("接続先を差し替えられる ?host= は捨てる", () => {
    const target = resolveDbTestTarget({ DB_TEST_URL: `${LOCAL}?host=db.example.com` }, "ab12")!
    expect(target.baseUrl).toBe(LOCAL)
    expect(withDatabase(target.baseUrl, "x")).toBe(URL_OF("127.0.0.1:5432", "/x"))
  })

  it("変数どうしで違う DB・SQL に入れられない DB 名は断る", () => {
    const other = URL_OF("127.0.0.1:5432", "/other")
    expect(() => resolveDbTestTarget({ DB_TEST_URL: LOCAL, OWNERSHIP_DB_TEST_URL: other }, "ab12")).toThrow("同じ DB")
    for (const rest of ["", "/", '/a"b', "/a%22b"]) {
      expect(() => resolveDbTestTarget({ DB_TEST_URL: URL_OF("localhost", rest) }, "ab12")).toThrow("DB 名")
    }
  })

  it("消すのは、この回に作った名前の DB だけ", async () => {
    const target = resolveDbTestTarget({ DB_TEST_URL: LOCAL }, "ab12")!
    const unsafe = vi.fn(async () => [])
    for (const name of [target.template, "postgres", "shopping_memos_test_fffff_01234567"]) {
      await expect(dropDatabase({ unsafe } as never, target, name)).rejects.toThrow("この回に作った DB ではない")
    }
    expect(unsafe).not.toHaveBeenCalled()
    await dropDatabase({ unsafe } as never, target, `${target.prefix}01234567`)
    expect(unsafe).toHaveBeenCalledExactlyOnceWith('DROP DATABASE IF EXISTS "shopping_memos_test_fab12_01234567" WITH (FORCE)')
  })
})
