// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

/**
 * 外部のエージェントの道（#304）が、グループの鍵を開く部品を、決めた 1 つのファイルの外で使わないこと。
 * トークンの包みの DK があれば、鍵の仕組みではどのグループの鍵も開けるので、開く所をアプリの側で絞る（#428 の design の D5）
 */
const SRC = path.resolve(import.meta.dirname, "../../..")
const ROOTS = ["modules/mcp", "app/api/mcp"]
/** domain/crypto の、グループの鍵・本人の鍵の対・アカウントの鍵の部品があるファイル */
const FORBIDDEN_FILES = ["groupKey", "groupChain", "identityKey", "sealedKey", "qrInvite", "recoveryKey", "deviceCopy"]
/** 使えると確かめたグループの鍵を開くファイルと、そこでだけ使ってよい名前。増やすときは、設計から見直す */
const OPENER = path.join("modules/mcp", "application/services/openGroup.ts")
const OPENER_NAMES = ["importGroupValueKey", "openChain", "wipe"]
/** 名前の一覧をすり抜ける読み込み方と、端末のためのグループの鍵の部品 */
const FORBIDDEN_IMPORTS =
  /crypto\/(?!index)[\w.]+"|import\(|\*( as \w+)? from "@\/modules\/e2ee|e2ee\/application\/client\/group|[gG]roupKey(Wraps?|s)\b/
/** 使えるかを確かめてから呼ぶ部品と、使ってよいファイル（定義しているファイルも含む） */
const GUARDED: Record<string, string[]> = {
  readOwnChains: ["infrastructure/DrizzleMcpItemReader.ts"],
  openGroup: [
    "application/services/listGroupsTool.ts",
    "application/services/listItemsTool.ts",
    "application/services/openGroup.ts",
    "application/services/writeRequest.ts",
  ],
}

const read = (file: string) => readFileSync(path.join(SRC, file), "utf8")
const sources = ROOTS.flatMap((root) =>
  readdirSync(path.join(SRC, root), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !file.includes("__tests__"))
    .map((file) => path.join(root, file))
)

/** crypto/index.ts が、それぞれのファイルから出している名前 */
function exportedFrom(file: string): string[] {
  const index = read("modules/e2ee/domain/crypto/index.ts")
  const blocks = [...index.matchAll(/export (?:type )?\{([^}]*)\} from "\.\/(\w+)"/g)]
  return blocks
    .filter(([, , from]) => from === file)
    .flatMap(([, names]) => names.split(",").map((name) => name.replace(/\btype\b/, "").trim()))
    .filter(Boolean)
}

describe("外部のエージェントの道は、決めた所の外でグループの鍵を開かない", () => {
  const forbidden = FORBIDDEN_FILES.flatMap(exportedFrom)
  const usedIn = (file: string) => {
    const words = new Set(read(file).match(/\w+/g))
    return forbidden.filter((name) => words.has(name)).sort()
  }

  it("調べる対象と、使ってはいけない名前が空でない", () => {
    expect(sources).toContain(path.join("modules/mcp", "application/services/McpAuthenticator.ts"))
    expect(sources).toContain(path.join("app/api/mcp", "route.ts"))
    for (const file of FORBIDDEN_FILES) expect(exportedFrom(file), file).not.toEqual([])
    expect(forbidden).toEqual(
      expect.arrayContaining(["openSelfWrap", "openPreviousKey", "openSealedGroupKey", ...OPENER_NAMES])
    )
  })

  it("例外は 1 つのファイルの 3 つの名前だけで、余っていない", () => {
    expect(sources.filter((file) => usedIn(file).length > 0)).toEqual([OPENER])
    expect(usedIn(OPENER)).toEqual(OPENER_NAMES)
  })

  it.each(Object.entries(GUARDED))("%s を使うのは、決めたファイルだけ", (name, files) => {
    const users = sources.filter((file) => new RegExp(`\\b${name}\\b`).test(read(file)))
    expect(users.sort()).toEqual(files.map((file) => path.join("modules/mcp", file)))
  })

  it.each(sources)("%s", (file) => {
    const allowed = file === OPENER ? OPENER_NAMES : []
    expect(usedIn(file).filter((name) => !allowed.includes(name))).toEqual([])
    expect(read(file)).not.toMatch(FORBIDDEN_IMPORTS)
  })
})
