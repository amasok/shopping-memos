import { globSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it, expect } from "vitest"
import { CLIENT_ONLY_QUERY_NAMES, completedHistoryHref, listDetailHref, newListHref } from "../routes"

describe("listDetailHref", () => {
  it("/lists/detail?id=<id> を返す", () => {
    expect(listDetailHref("abc-123")).toBe("/lists/detail?id=abc-123")
  })
  it("ID を URL エンコードする", () => {
    expect(listDetailHref("a b&c")).toBe("/lists/detail?id=a%20b%26c")
  })
})

describe("newListHref", () => {
  it("何も渡さなければクエリを付けない", () => {
    expect(newListHref()).toBe("/lists/new")
    expect(newListHref({ itemIds: [], groupId: undefined })).toBe("/lists/new")
  })
  it("商品とグループを渡す。カンマはそのまま、ID は URL エンコードする", () => {
    expect(newListHref({ groupId: "g&1" })).toBe("/lists/new?groupId=g%261")
    expect(newListHref({ itemIds: ["a", "b,c"], groupId: "g1" })).toBe("/lists/new?itemIds=a,b%2Cc&groupId=g1")
  })
})

describe("completedHistoryHref", () => {
  it("ID を URL エンコードして /history?completed=<id> を返す", () => {
    expect(completedHistoryHref("a&b")).toBe("/history?completed=a%26b")
  })
})

describe("画面のクエリ名の一覧（Service Worker が無視する）", () => {
  const root = join(process.cwd(), "src")
  // 認証の画面のクエリは、一覧に入れない
  const authPages = ["app/login/page.tsx", "app/onboarding/page.tsx"]
  const sources = globSync("{app,components,hooks,contexts}/**/*.{ts,tsx}", { cwd: root })
    .filter((file) => !file.includes("__tests__") && !file.startsWith("app/api/") && !authPages.includes(file))
    .map((file) => ({ file, code: readFileSync(join(root, file), "utf8") }))

  it("認証の画面のクエリ名は入れない", () => {
    for (const name of ["callbackUrl", "reauth"]) expect(CLIENT_ONLY_QUERY_NAMES).not.toContain(name)
  })

  it("画面はクエリ名を一覧から読む（直に書くと、オフラインで開けないクエリができる）", () => {
    expect(sources.some(({ file }) => file === "app/lists/new/page.tsx")).toBe(true)
    const literal = sources.filter(({ code }) => /[pP]arams\.get\(\s*["'`]/.test(code)).map(({ file }) => file)
    expect(literal).toEqual([])
  })

  it("リスト・履歴のクエリ付きの URL は、ここの関数で作る", () => {
    const handwritten = sources.filter(({ code }) => /["'`]\/(lists|history)[\w/-]*\?/.test(code)).map(({ file }) => file)
    expect(handwritten).toEqual([])
  })
})
