import { describe, expect, it } from "vitest"
import { E2EE_WRITE_REJECTIONS } from "../e2ee"
import { PUSH_REJECTIONS, pushRejectionOf } from "../sync"

describe("PUSH_REJECTIONS（#388）", () => {
  it("端末のキューに残る値なので、文字列を変えない", () => {
    expect(PUSH_REJECTIONS).toEqual({
      forbidden: "forbidden",
      notFound: "not_found",
      listCompleted: "list_completed",
      invalidReference: "invalid_reference",
      invalidPatch: "invalid_patch",
      idConflict: "id_conflict",
      opConflict: "op_conflict",
      notAllowedInGroup: "E2EE_NOT_ALLOWED_IN_GROUP",
      groupKeyOutdated: "E2EE_GROUP_KEY_OUTDATED",
      noKeys: "E2EE_NO_KEYS",
      keyOutdated: "E2EE_KEY_OUTDATED",
      plaintextRejected: "E2EE_PLAINTEXT_REJECTED",
    })
  })

  it("暗号化した値を断る理由を、すべて含む", () => {
    expect(Object.values(PUSH_REJECTIONS)).toEqual(expect.arrayContaining(Object.values(E2EE_WRITE_REJECTIONS)))
  })
})

describe("pushRejectionOf（#388）", () => {
  it.each(Object.values(PUSH_REJECTIONS))("%s は、再送への答えの形でも同じ理由になる", (reason) => {
    expect(pushRejectionOf(reason)).toBe(reason)
    expect(pushRejectionOf(`rejected:${reason}`)).toBe(reason)
  })

  it.each([
    [undefined, undefined],
    ["", ""],
    ["rejected", "rejected"],
    ["rejected:", ""],
    ["applied", "applied"],
    ["conflict:deleted", "conflict:deleted"],
    ["REJECTED:forbidden", "REJECTED:forbidden"],
    ["something_new", "something_new"],
    // 外すのは先頭の 1 つだけ
    ["rejected:rejected:forbidden", "rejected:forbidden"],
  ])("%j は %j になる", (reason, expected) => {
    expect(pushRejectionOf(reason)).toBe(expected)
  })
})
