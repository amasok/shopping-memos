import { describe, expect, it } from "vitest"
import { rejectEncryptedColumns } from "../e2eeRules"

const body = Buffer.alloc(40, 7).toString("base64url")
const GROUP_VALUE = `e1.gAAAAAAAAAAAAAAA1.${body}`
const keySet = (over: object = {}) => ({ generation: 1, authKeyHash: "h", migratedAt: null, ...over })

describe("グループの鍵の値（e1.g）の受け付け（#300）", () => {
  it.each([
    ["鍵のある利用者", keySet(), "E2EE_KEY_OUTDATED"],
    ["移行済みの利用者", keySet({ migratedAt: new Date() }), "E2EE_KEY_OUTDATED"],
    ["作り直しの後の利用者", keySet({ generation: 2, authKeyHash: null }), "E2EE_KEY_OUTDATED"],
    ["鍵のない利用者", null, "E2EE_NO_KEYS"],
  ])("%sの個人の行には書けない", (_, keys, reason) => {
    expect(rejectEncryptedColumns(keys, null, [GROUP_VALUE])).toBe(reason)
  })

  it("グループの行には、個人の鍵の値と同じく書けない", () => {
    expect(rejectEncryptedColumns(keySet(), "g", [GROUP_VALUE])).toBe("E2EE_NOT_ALLOWED_IN_GROUP")
    expect(rejectEncryptedColumns(keySet(), "g", [`e1.p1.${body}`])).toBe("E2EE_NOT_ALLOWED_IN_GROUP")
  })

  it("今までの値の扱いは変わらない", () => {
    expect(rejectEncryptedColumns(keySet(), null, [`e1.p1.${body}`, "牛乳", null, undefined])).toBeNull()
    expect(rejectEncryptedColumns(keySet({ migratedAt: new Date() }), "g", ["牛乳"])).toBeNull()
  })
})
