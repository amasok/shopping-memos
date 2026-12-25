// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

/**
 * 外部のエージェントの道（#304）が、グループの鍵を開く部品を使わないこと。
 * トークンの包みの DK があれば、鍵の仕組みではグループの鍵も開けるので、アプリの側で使わないことを守る
 */
const SRC = path.resolve(import.meta.dirname, "../../..")
const ROOTS = ["modules/mcp", "app/api/mcp"]
/** domain/crypto の、グループの鍵・本人の鍵の対・アカウントの鍵の部品があるファイル */
const FORBIDDEN_FILES = ["groupKey", "identityKey", "sealedKey", "qrInvite", "recoveryKey", "deviceCopy"]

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

describe("外部のエージェントの道は、グループの鍵を開かない", () => {
  const forbidden = FORBIDDEN_FILES.flatMap(exportedFrom)

  it("調べる対象と、使ってはいけない名前が空でない", () => {
    expect(sources).toContain(path.join("modules/mcp", "application/services/McpAuthenticator.ts"))
    expect(sources).toContain(path.join("app/api/mcp", "route.ts"))
    for (const file of FORBIDDEN_FILES) expect(exportedFrom(file), file).not.toEqual([])
    expect(forbidden).toEqual(expect.arrayContaining(["openSelfWrap", "openSealedGroupKey", "importGroupValueKey"]))
  })

  it.each(sources)("%s", (file) => {
    const words = new Set(read(file).match(/\w+/g))
    expect(forbidden.filter((name) => words.has(name))).toEqual([])
    expect(read(file)).not.toMatch(/crypto\/(?!index)\w+"|import\(|\* as \w+ from "@\/modules\/e2ee|[gG]roupKey(Wrap|s)\b/)
  })
})
