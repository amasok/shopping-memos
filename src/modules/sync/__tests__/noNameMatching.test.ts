// @vitest-environment node
import { describe, expect, it } from "vitest"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

/**
 * 同期と取り込みのサーバーの処理が、名前で照合する関数を使っていないことを、import を読んで確かめる（#298）。
 * E2EE（#299）ではサーバーが名前を読めないので、照合は端末がする。サーバーは ID だけで当てる
 */

const SYNC_MODULE = path.resolve(import.meta.dirname, "..")

/** 名前で照合する関数と、その中で名前を照合する関数（ID で当てる applyFinishPlanByIds などは含まない） */
const FORBIDDEN_NAMES =
  /^(findScopedCandidatesByNames|deleteScopedItemsByName|deleteCatalogItemsWithList|selectItemsTo\w+|applyFinishPlan|applyRevertPlan)$/
/** 名前の照合の規則のモジュール（どの書き方でも import しない） */
const FORBIDDEN_MODULE = /\/catalogMatch$/

function listSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) return name === "__tests__" ? [] : listSources(full)
    return /\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) ? [full] : []
  })
}

/** ソースの import・再エクスポート・動的 import のうち、名前の照合に当たるもの */
function forbiddenImports(raw: string): string[] {
  // コメントの中の引用符や ; で import 文を読み落とさないよう、先にコメントを除く
  const source = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
  const found: string[] = []
  for (const [, clause, from] of source.matchAll(/\b(?:import|export)\s+([^"';]*?)\s*from\s*["']([^"']+)["']/g)) {
    if (FORBIDDEN_MODULE.test(from)) found.push(from)
    const named = clause.match(/\{([^}]*)\}/)?.[1] ?? ""
    for (const part of named.split(",")) {
      const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]
      if (FORBIDDEN_NAMES.test(name)) found.push(name)
    }
    // まとめて import すると、使う関数が分からない
    if (/\*/.test(clause) && /\/shopping\//.test(from)) found.push(`* from ${from}`)
  }
  for (const [, from] of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)) {
    if (FORBIDDEN_MODULE.test(from) || /\/shopping\//.test(from)) found.push(`import(${from})`)
  }
  return found
}

describe("同期と取り込みのサーバーの処理", () => {
  it("同期と取り込みのサーバーの処理は名前の照合を使わない", () => {
    const sources = listSources(SYNC_MODULE)
    const names = sources.map((f) => path.basename(f))
    // 調べる対象が空になっていないこと
    expect(names).toEqual(expect.arrayContaining(["SyncPushService.ts", "DataMergeService.ts"]))

    const violations = sources.flatMap((file) =>
      forbiddenImports(readFileSync(file, "utf8")).map((name) => `${path.relative(SYNC_MODULE, file)}: ${name}`)
    )
    expect(violations).toEqual([])
  })

  it("調べ方: 名前の照合の import は別名・複数行・まとめての import でも見つけ、ID で当てる関数は通す", () => {
    expect(forbiddenImports(`import {\n  applyFinishPlan as apply,\n  applyRevertPlan,\n} from "../x"`)).toEqual([
      "applyFinishPlan",
      "applyRevertPlan",
    ])
    expect(forbiddenImports(`import { selectItemsToPurchase } from "@/modules/shopping/domain/services/catalogMatch"`)).toHaveLength(2)
    expect(forbiddenImports(`import {\n  // it's; "x"\n  applyFinishPlan, /* ' */\n} from "../x"`)).toEqual(["applyFinishPlan"])
    expect(forbiddenImports(`import * as c from "@/modules/shopping/application/services/catalogItemScope"`)).toHaveLength(1)
    expect(forbiddenImports(`const c = await import("@/modules/shopping/domain/services/catalogMatch")`)).toHaveLength(1)
    expect(forbiddenImports(`import { applyFinishPlanByIds, applyRevertPlanByIds, readListEntries } from "../x"`)).toEqual([])
  })
})
