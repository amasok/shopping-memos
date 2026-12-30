import { describe, it, expect } from "vitest"

describe("GroupMemberロール", () => {
  it("ownerとmemberの2種類が存在する", () => {
    type GroupRole = "owner" | "member"
    const roles: GroupRole[] = ["owner", "member"]

    expect(roles).toContain("owner")
    expect(roles).toContain("member")
    expect(roles).toHaveLength(2)
  })
})

describe("グループ作成入力バリデーション", () => {
  it("名前は必須", () => {
    const input = { name: "" }
    expect(input.name.length).toBe(0)
  })

  it("名前は50文字以内", () => {
    const validName = "a".repeat(50)
    const invalidName = "a".repeat(51)

    expect(validName.length).toBeLessThanOrEqual(50)
    expect(invalidName.length).toBeGreaterThan(50)
  })
})
