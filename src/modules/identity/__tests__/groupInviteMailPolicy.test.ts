import { describe, expect, it } from "vitest"
import { decideGroupInviteMail } from "../domain/services/groupInviteMailPolicy"

const none = { total: 0, sender: 0, ip: 0, recipient: 0 }

describe("招待のメールを送ってよいかの判定（#300）", () => {
  it.each([
    ["何も送っていない", none, "send"],
    ["どれも上限の 1 つ手前", { total: 29, sender: 9, ip: 19, recipient: 2 }, "send"],
    ["全体の上限", { ...none, total: 30 }, "unavailable"],
    ["送る人の上限", { ...none, sender: 10 }, "unavailable"],
    ["IP の上限", { ...none, ip: 20 }, "unavailable"],
    ["宛先の上限", { ...none, recipient: 3 }, "silent"],
    ["宛先と全体の上限", { ...none, recipient: 3, total: 30 }, "unavailable"],
  ] as const)("%s", (_label, counts, expected) => {
    expect(decideGroupInviteMail(counts)).toBe(expected)
  })
})
