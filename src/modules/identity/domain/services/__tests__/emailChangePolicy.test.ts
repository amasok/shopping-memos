// @vitest-environment node
import { describe, expect, it } from "vitest"
import { canIssueCode, isCodeUsable } from "../emailChangePolicy"

/** アドレスを変えるコードの決まり（#462 の design D2） */
const NOW = new Date("2026-12-28T03:00:00.000Z")
const at = (ms: number) => new Date(NOW.getTime() + ms)

describe("新しいコードを作ってよいか", () => {
  it.each([
    ["前のコードがない", null, true],
    ["ちょうど 60 秒前", at(-60_000), true],
    ["60 秒に 1 ミリ秒足りない", at(-59_999), false],
    ["時計のずれで、前のコードが先の時刻", at(1_000), false],
  ])("%s", (_name, last, expected) => {
    expect(canIssueCode(last, NOW)).toBe(expected)
  })
})

describe("コードを照合してよいか", () => {
  const code = { sessionId: "s1", attempts: 0, expiresAt: at(1) }
  it.each([
    ["期限の前で、始めたセッション", code, true],
    ["期限ちょうど", { ...code, expiresAt: NOW }, false],
    ["別のセッション", { ...code, sessionId: "s2" }, false],
    ["2 回まちがえた後", { ...code, attempts: 2 }, true],
    ["3 回まちがえた後", { ...code, attempts: 3 }, false],
  ])("%s", (_name, issued, expected) => {
    expect(isCodeUsable(issued, "s1", NOW)).toBe(expected)
  })
})
