// @vitest-environment node
import { readFileSync } from "fs"
import { spawnSync } from "child_process"
import { createHash } from "crypto"
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readdirSync } from "fs"
import { tmpdir } from "os"
import path from "path"
import { parse } from "yaml"
import { describe, it, expect } from "vitest"

/**
 * CI ワークフロー（.github/workflows/ci.yml）の E2E ジョブ構成を検証する。
 *
 * Issue #74: ログイン済み E2E（e2e/auth）は実DBに接続するが、
 * CI の E2E ジョブはダミーの DATABASE_URL のまま実行されていたため、
 * main の CI が失敗し続けていた。同じ問題の再発を防ぐ。
 */

type Step = { name?: string; run?: string; uses?: string; if?: string; env?: Record<string, string> }
type Shard = { suite: string; shard: number; shards: number }
type Job = {
  "runs-on"?: string
  needs?: string | string[]
  uses?: string
  name?: string
  if?: string
  strategy?: { "fail-fast"?: boolean; matrix?: { include?: Shard[] } }
  "timeout-minutes"?: number
  environment?: string
  permissions?: Record<string, string>
  concurrency?: { group?: string; "cancel-in-progress"?: string | boolean }
  services?: Record<string, { image?: string; env?: Record<string, string> }>
  env?: Record<string, string>
  steps: Step[]
}
type Trigger = { branches?: string[]; paths?: string[]; "paths-ignore"?: string[] }
type Workflow = {
  on: { push?: Trigger; pull_request?: Trigger }
  permissions?: Record<string, string>
  concurrency?: { group?: string; "cancel-in-progress"?: string | boolean }
  jobs: Record<string, Job>
}

const readWorkflow = (file: string) =>
  parse(readFileSync(path.resolve(__dirname, "../../.github/workflows", file), "utf-8")) as Workflow
const workflow = readWorkflow("ci.yml")
const preview = readWorkflow("preview.yml")
// E2E の本体。組に分けて同時に流し、結果は e2e ジョブ（必須チェックの「E2E Tests」）がまとめる
const e2e = workflow.jobs["e2e-shard"]

function stepIndex(command: string): number {
  return e2e.steps.findIndex((s) => s.run?.includes(command))
}

describe("CI ワークフローの Test ジョブ（実 DB のテストも流す）", () => {
  const test = workflow.jobs.test
  const migrate = test.steps.findIndex((s) => s.run?.includes("db:migrate"))
  const coverage = test.steps.findIndex((s) => s.run?.includes("test:coverage"))

  it("Postgres サービスを起動し、テストの前にマイグレーションを適用する", () => {
    expect(test.services?.postgres?.image).toMatch(/^postgres:/)
    expect(migrate).toBeGreaterThanOrEqual(0)
    expect(coverage).toBeGreaterThan(migrate)
  })

  it("実 DB のテストが飛ばされないよう、接続先を渡す。secret は使わない", () => {
    const env = test.steps[coverage].env ?? {}
    for (const name of ["DATABASE_URL", "OWNERSHIP_DB_TEST_URL", "DB_TEST_URL"]) {
      expect(env[name]).toMatch(/@127\.0\.0\.1:5432\//)
    }
    expect(test.steps[migrate].env?.DATABASE_URL).toBe(env.DATABASE_URL)
    expect(JSON.stringify(test)).not.toContain("secrets.")
  })

  it("テスト用の鍵は scripts/test-db.sh と同じ値にする", () => {
    const script = readFileSync(path.resolve(__dirname, "../../scripts/test-db.sh"), "utf-8")
    const env = test.steps[coverage].env ?? {}
    for (const name of ["FIELD_ENCRYPTION_KEYS", "FIELD_ENCRYPTION_ACTIVE_KEY", "EMAIL_LOOKUP_KEY"]) {
      expect(script).toContain(`export ${name}="${env[name]}"`)
    }
  })
})

describe("CI ワークフローの E2E ジョブ", () => {
  it("E2E ジョブが定義されている", () => {
    expect(e2e).toBeDefined()
  })

  it("Postgres サービスを起動する", () => {
    const images = Object.values(e2e.services ?? {}).map((s) => s.image ?? "")
    expect(images.some((image) => image.startsWith("postgres"))).toBe(true)
  })

  it("DATABASE_URL がダミーではなく Postgres サービスを指す", () => {
    const url = e2e.env?.DATABASE_URL ?? ""
    expect(url).toMatch(/^postgres(ql)?:\/\/.+@localhost:5432\//)
    expect(url).not.toContain("dummy")
  })

  it("Better Auth に必要な値（secret・OTP の記録の鍵・Turnstile のテスト用のキー）が設定されている（#61 A3a）", () => {
    expect(e2e.env?.BETTER_AUTH_SECRET?.length ?? 0).toBeGreaterThanOrEqual(32)
    expect(e2e.env?.OTP_EVENT_HMAC_KEY?.length ?? 0).toBeGreaterThanOrEqual(32)
    expect(e2e.env?.OTP_EVENT_HMAC_KEY).not.toBe(e2e.env?.BETTER_AUTH_SECRET)
    expect(e2e.env?.TURNSTILE_SECRET_KEY).toMatch(/^1x0000/)
    expect(e2e.env?.NEXT_PUBLIC_TURNSTILE_SITE_KEY).toMatch(/^1x0000/)
    expect(e2e.env?.TURNSTILE_CHALLENGE_SECRET_KEY).toMatch(/^1x0000/)
    expect(e2e.env?.NEXT_PUBLIC_TURNSTILE_CHALLENGE_SITE_KEY).toMatch(/^1x0000/)
  })

  it("E2E 実行前にマイグレーションを適用する", () => {
    const migrate = stepIndex("db:migrate")
    const runE2E = stepIndex("test:e2e")
    expect(migrate).toBeGreaterThanOrEqual(0)
    expect(runE2E).toBeGreaterThan(migrate)
  })

  it("E2E 実行前に本番ビルドを作成する", () => {
    const build = stepIndex("npm run build")
    const runE2E = stepIndex("test:e2e")
    expect(build).toBeGreaterThanOrEqual(0)
    expect(runE2E).toBeGreaterThan(build)
  })

  it("Auth.js の値（AUTH_SECRET・AUTH_TRUST_HOST）は使わない（#61 A3a で Better Auth に切り替えた）", () => {
    expect(e2e.env?.AUTH_SECRET).toBeUndefined()
    expect(e2e.env?.AUTH_TRUST_HOST).toBeUndefined()
  })

  it("playwright.config.ts が CI では本番ビルド（npm run start）で起動する", () => {
    const config = readFileSync(
      path.resolve(__dirname, "../../playwright.config.ts"),
      "utf-8"
    )
    expect(config).toContain("process.env.CI")
    expect(config).toContain("E2E_TEST=true npm run start")
    expect(config).toContain("E2E_BUILD=true E2E_TEST=true npm run dev")
  })

  it("E2E 用のビルドは E2E_BUILD=true で作成する（E2E 専用ルートを含める。#70）", () => {
    const build = e2e.steps[stepIndex("npm run build")]
    expect(build.env?.E2E_BUILD ?? "").toBe("true")
  })

  it("通常の Build ジョブは E2E_BUILD を設定しない（本番相当のビルドに E2E 専用ルートを含めない）", () => {
    const build = workflow.jobs.build
    expect(build.env?.E2E_BUILD).toBeUndefined()
    for (const step of build.steps) {
      expect(step.env?.E2E_BUILD).toBeUndefined()
      expect(step.run ?? "").not.toContain("E2E_BUILD")
    }
  })

  it("E2E 実行前に x-e2e-token 用の E2E_SEED_TOKEN をランダムに生成する", () => {
    const token = e2e.steps.findIndex((s) => s.run?.includes("E2E_SEED_TOKEN="))
    expect(token).toBeGreaterThanOrEqual(0)
    expect(e2e.steps[token].run).toContain("openssl rand")
    expect(token).toBeLessThan(stepIndex("test:e2e"))
    // 固定値をワークフローに書かない
    expect(e2e.env?.E2E_SEED_TOKEN).toBeUndefined()
  })

  it("playwright.config.ts は E2E_SEED_TOKEN が未設定ならランダムに生成する", () => {
    const config = readFileSync(
      path.resolve(__dirname, "../../playwright.config.ts"),
      "utf-8"
    )
    expect(config).toContain("process.env.E2E_SEED_TOKEN ||= randomBytes(32)")
  })

  it("通常の E2E の後に offline プロジェクトを E2E_OFFLINE=true で実行する", () => {
    const runE2E = stepIndex("test:e2e")
    const offline = stepIndex("--project=offline")
    expect(offline).toBeGreaterThan(runE2E)
    expect(e2e.steps[offline].run).toContain("E2E_OFFLINE=true")
  })

  it("playwright.config.ts の offline プロジェクトは E2E_OFFLINE のときだけ有効（通常の test:e2e に混ざらない）", () => {
    const config = readFileSync(
      path.resolve(__dirname, "../../playwright.config.ts"),
      "utf-8"
    )
    expect(config).toMatch(/process\.env\.E2E_OFFLINE\s*\?\s*\[\s*\{\s*name: "offline"/)
    // ポートは E2E_OFFLINE_PORT（既定 3100）。解決された値は playwright-config.test.ts で確かめる（#142）
    expect(config).toContain("npx next start -p ${E2E_OFFLINE_PORT}")
  })

  describe("組に分けて同時に流す", () => {
    const shards = e2e.strategy?.matrix?.include ?? []

    it.each(["guest", "auth"])("%s の組は 1 から組の数まで抜けも重なりもなくそろう", (suite) => {
      const own = shards.filter((s) => s.suite === suite)
      expect(own.length).toBeGreaterThan(0)
      expect(own.map((s) => s.shard)).toEqual(own.map((_, i) => i + 1))
      for (const s of own) expect(s.shards).toBe(own.length)
    })

    it("1 つの組が落ちても、ほかの組を止めない", () => {
      expect(e2e.strategy?.["fail-fast"]).toBe(false)
    })

    it("組の種類・番号・数は matrix から渡す", () => {
      const step = e2e.steps[stepIndex("test:e2e")]
      expect(step.env).toEqual({
        SUITE: "${{ matrix.suite }}",
        SHARD: "${{ matrix.shard }}",
        SHARDS: "${{ matrix.shards }}",
      })
      expect(step.run).toContain('--shard="$SHARD/$SHARDS"')
      expect(step.if).toBeUndefined()
    })

    it("グループの暗号化（#300）は、E2E_GROUP_E2EE=true で、通常の E2E の後に流す", () => {
      const index = stepIndex("--project=group-e2ee")
      expect(index).toBeGreaterThan(stepIndex("test:e2e"))
      expect(e2e.steps[index].run).toContain("E2E_GROUP_E2EE=true")
    })

    it.each(["offline", "group-e2ee"])("%s は、matrix にある組のちょうど 1 つで流す", (project) => {
      const condition = e2e.steps[stepIndex(`--project=${project}`)].if ?? ""
      const [, suite, shard] = /^matrix\.suite == '(\w+)' && matrix\.shard == (\d+)$/.exec(condition) ?? []
      expect(shards.filter((s) => s.suite === suite && s.shard === Number(shard))).toHaveLength(1)
    })
  })

  describe("結果をまとめる「E2E Tests」（main の必須チェック）", () => {
    const summary = workflow.jobs.e2e

    it("組が落ちても飛ばされず、必ず結果を出す", () => {
      expect(summary.name).toBe("E2E Tests")
      expect([summary.needs ?? []].flat()).toEqual(["e2e-shard"])
      // always() がないと、組が落ちたときに skipped になり、必須チェックを通ったことになる
      expect(summary.if).toBe("always()")
    })

    it.each([
      ["success", true],
      ["failure", false],
      ["cancelled", false],
      ["skipped", false],
      ["", false],
    ])("組の結果が「%s」のとき、成功になるか: %s", (value, ok) => {
      expect(summary.steps).toHaveLength(1)
      const [step] = summary.steps
      expect(step.if).toBeUndefined()
      expect(step.env).toEqual({ RESULT: "${{ needs.e2e-shard.result }}" })
      const result = spawnSync("bash", ["-e", "-c", step.run ?? ""], { env: { ...process.env, RESULT: value } })
      expect(result.status === 0).toBe(ok)
    })
  })

  describe("実行する Playwright のプロジェクト（#142）", () => {
    const runStep = () => e2e.steps[stepIndex("test:e2e")]

    /** E2E の run を、npm を引数を出力するだけの偽物に差し替えて実行し、渡された引数を返す */
    function argsFor(ref: string, shard: Shard): string[] {
      const bin = mkdtempSync(path.join(tmpdir(), "fake-npm-"))
      writeFileSync(path.join(bin, "npm"), '#!/bin/bash\nfor a in "$@"; do echo "$a"; done\n')
      chmodSync(path.join(bin, "npm"), 0o755)
      const result = spawnSync("bash", ["-e", "-c", runStep().run ?? ""], {
        env: {
          ...process.env,
          SUITE: shard.suite,
          SHARD: String(shard.shard),
          SHARDS: String(shard.shards),
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_REF: ref,
        },
        encoding: "utf-8",
      })
      rmSync(bin, { recursive: true, force: true })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.split("\n")
    }

    it("式を run に直接埋め込まない", () => {
      expect(runStep().run ?? "").not.toContain("${{")
    })

    it.each([["refs/pull/2/merge"], ["refs/tags/v1.0.0"]])(
      "E2E ジョブが動くときは、Mobile Chrome も含めて全部流す（%s）",
      (ref) => {
        const shards = e2e.strategy?.matrix?.include ?? []
        const projects = new Set<string>()
        for (const shard of shards) {
          const args = argsFor(ref, shard)
          expect(args).toContain(`--shard=${shard.shard}/${shard.shards}`)
          const own = args.filter((a) => a.startsWith("--project=")).map((a) => a.slice("--project=".length))
          // 同じ種類の組は同じプロジェクトを割る（違うと、割ったときに漏れる）
          expect(own).toEqual(shard.suite === "auth" ? ["chromium-auth"] : ["chromium", "Mobile Chrome"])
          for (const name of own) projects.add(name)
        }
        expect([...projects].sort()).toEqual(["Mobile Chrome", "chromium", "chromium-auth"])
      }
    )

    it("npm run test:e2e:local と同じプロジェクトを流し、ローカルではログイン済みを 1 ワーカーにする", () => {
      const script = readFileSync(path.resolve(__dirname, "../../scripts/e2e-local.sh"), "utf-8")
      for (const name of ["chromium", "chromium-auth", "Mobile Chrome"]) {
        expect(script).toContain(`--project=${name.includes(" ") ? `"${name}"` : name}`)
      }
      expect(script).toContain("E2E_OFFLINE=true npx playwright test --project=offline")
      expect(script).toContain("E2E_GROUP_E2EE=true npx playwright test --project=group-e2ee")
      // ログイン済みのテストは同じユーザーを共有するので、並列だと干渉する（CI は workers: 1）
      expect(script).toContain("--project=chromium-auth --workers=1")
    })

    it("指定するプロジェクト名が playwright.config.ts に存在する", () => {
      const config = readFileSync(path.resolve(__dirname, "../../playwright.config.ts"), "utf-8")
      for (const name of ["chromium", "chromium-auth", "Mobile Chrome"]) {
        expect(config).toContain(`name: "${name}"`)
      }
    })
  })

  it("Playwright が対応する OS バージョンに固定されている", () => {
    // ubuntu-latest は OS 更新で Playwright 未対応になり得る（26.04 で発生）
    expect(e2e["runs-on"]).toMatch(/^ubuntu-\d{2}\.\d{2}$/)
  })

  it("ジョブにタイムアウトが設定されている", () => {
    expect(e2e["timeout-minutes"]).toBeGreaterThan(0)
  })
})

describe("Preview への反映（preview.yml）(#460)", () => {
  const advance = preview.jobs["advance-develop"]
  const confirm = preview.jobs["confirm-deploy"]

  it("main への push だけで動く（PR・タグ・手動・ほかのワークフローからは動かない）", () => {
    expect(preview.on).toEqual({ push: { branches: ["main"] } })
  })

  it("1 本ずつ動かし、migrate の途中で取り消さない（#94 #134）", () => {
    // github.ref や github.sha を含めると、別の group になり直列にならないので、固定の名前にする
    expect(preview.concurrency).toEqual({ group: "preview", "cancel-in-progress": false })
  })

  it("migrate が成功したときだけ、develop を進める", () => {
    expect(Object.keys(preview.jobs)).toEqual(["migrate-develop", "advance-develop", "confirm-deploy"])
    expect(advance.needs).toBe("migrate-develop")
    expect(confirm.needs).toBe("advance-develop")
    for (const job of Object.values(preview.jobs)) expect(job.if).toBeUndefined()
  })

  it("書き込みの権限は、パッケージを入れず secret も読まない advance-develop だけに渡す", () => {
    expect(preview.permissions).toEqual({ contents: "read" })
    expect(preview.jobs["migrate-develop"].permissions).toBeUndefined()
    expect(advance.permissions).toEqual({ contents: "write" })
    expect(confirm.permissions).toEqual({ contents: "read", statuses: "read" })
    expect(advance.steps.some((s) => s.uses || /npm|npx/.test(s.run ?? ""))).toBe(false)
    expect(JSON.stringify(advance)).not.toContain("secrets.")
  })

  it("式を run に直接埋め込まない", () => {
    for (const job of Object.values(preview.jobs)) {
      for (const step of job.steps) expect(step.run ?? "").not.toContain("${{")
    }
  })

  describe("develop を進める", () => {
    /** gh を偽物に差し替えて run を実行する。patch は進める API の成否、compare は比べた結果（null は失敗） */
    function exec(patch: boolean, compare: string | null) {
      const bin = mkdtempSync(path.join(tmpdir(), "fake-gh-"))
      const log = path.join(bin, "log")
      writeFileSync(
        path.join(bin, "gh"),
        `#!/bin/bash
echo "$*" >> "${log}"
case "$*" in
  *"-X PATCH"*) ${patch ? "echo abc" : "echo '{\"message\":\"Update is not a fast forward\"}'; exit 1"} ;;
  *) ${compare === null ? "echo '{\"message\":\"Not Found\"}'; exit 1" : `echo ${compare}`} ;;
esac
`,
      )
      chmodSync(path.join(bin, "gh"), 0o755)
      try {
        const result = spawnSync("bash", ["-e", "-c", advance.steps[0].run ?? ""], {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "abc" },
          encoding: "utf-8",
        })
        return { ...result, calls: readFileSync(log, "utf-8").trim().split("\n") }
      } finally {
        rmSync(bin, { recursive: true, force: true })
      }
    }

    it("main に入ったコミットへ、前にだけ進める", () => {
      expect(advance.steps).toHaveLength(1)
      const result = exec(true, null)
      expect(result.status, result.stderr).toBe(0)
      expect(result.calls).toEqual([
        "api -X PATCH repos/o/r/git/refs/heads/develop -f sha=abc -F force=false --jq .object.sha",
      ])
    })

    it.each(["ahead", "identical"])("進められなくても、develop がもうそのコミットを含む（%s）なら成功にする", (status) => {
      const result = exec(false, status)
      expect(result.status, result.stdout).toBe(0)
      expect(result.calls[1]).toBe("api repos/o/r/compare/abc...develop --jq .status")
    })

    it.each(["diverged", "behind", null])("進められず、develop がそのコミットを含まない（%s）なら失敗にする", (status) => {
      const result = exec(false, status)
      expect(result.status).toBe(1)
      expect(result.stdout).toContain("::error title=Cannot advance develop::")
    })
  })
  describe("Vercel のデプロイを待つ（#468）", () => {
    // gh は失敗しても、応答の本文を標準出力に出す
    const FAIL = `echo '{"message":"Server Error"}'; exit 1`

    /** states は status の API が順に返す値（最後の値を返し続ける。null は API の失敗）。sleep は待たずに回数だけ数える */
    function exec(states: (string | null)[], compare: string | null = "identical") {
      const bin = mkdtempSync(path.join(tmpdir(), "fake-gh-"))
      const log = path.join(bin, "log")
      const replies = states.map((s, i) => `${i + 1}) ${s === null ? FAIL : `echo "${s}"`} ;;`)
      const last = states[states.length - 1]
      writeFileSync(
        path.join(bin, "gh"),
        `#!/bin/bash
echo "$*" >> "${log}"
case "$*" in
  *compare*) ${compare === null ? "exit 1" : `echo ${compare}`} ;;
  *) case "$(grep -c /status "${log}")" in
    ${replies.join("\n    ")}
    *) ${last === null ? FAIL : `echo "${last}"`} ;;
  esac ;;
esac
`,
      )
      writeFileSync(path.join(bin, "sleep"), `#!/bin/bash\necho "sleep $*" >> "${log}"\n`)
      for (const name of ["gh", "sleep"]) chmodSync(path.join(bin, name), 0o755)
      try {
        const result = spawnSync("bash", ["-e", "-c", confirm.steps[0].run ?? ""], {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "abc" },
          encoding: "utf-8",
        })
        const calls = readFileSync(log, "utf-8").trim().split("\n")
        return { ...result, calls, waits: calls.filter((c) => c.startsWith("sleep")).length }
      } finally {
        rmSync(bin, { recursive: true, force: true })
      }
    }

    it("まだない・途中・API の失敗の間は待ち、success になったら成功にする", () => {
      const result = exec(["", null, "pending", "success"])
      expect(result.status, result.stderr).toBe(0)
      expect(result.waits).toBe(3)
      expect(result.calls[0]).toContain("api repos/o/r/commits/abc/status --jq")
      expect(result.calls[0]).toContain('.context == "Vercel"')
    })

    it.each(["failure", "error"])("デプロイの失敗（%s）は、待たずに失敗にする", (state) => {
      const result = exec([state])
      expect(result.status).toBe(1)
      expect(result.waits).toBe(0)
      expect(result.stdout).toContain(`Vercel の状態: ${state}`)
    })

    it.each(["identical", "diverged", null])("デプロイが作られないまま（develop は %s）なら、10 分で失敗にする", (compare) => {
      const result = exec([""], compare)
      expect(result.status).toBe(1)
      expect(result.waits).toBe(60)
      expect(result.stdout).toContain("::error title=Preview is not deployed::")
    })

    it("最後まで API が失敗しても、本文を混ぜずに「なし」と知らせる", () => {
      const result = exec([null])
      expect(result.status).toBe(1)
      expect(result.stdout).toContain("Vercel の状態: なし")
      expect(result.stdout).not.toContain("Server Error")
    })

    it.each(["", "failure"])("develop がもう先に進んでいれば、このコミットの状態が「%s」でも成功にする", (state) => {
      const result = exec([state], "ahead")
      expect(result.status, result.stdout).toBe(0)
      expect(result.stdout).toContain("::notice title=Superseded::")
    })
  })
})

describe("develop 用 DB のマイグレーション（preview.yml の migrate-develop ジョブ）(#134)", () => {
  const job = preview.jobs["migrate-develop"]
  const migrateStep = () => job.steps.find((s) => s.run?.includes("db:migrate"))

  it("DEVELOP_DATABASE_URL を使い、本番の接続文字列（NEON_DATABASE_URL）は読まない", () => {
    expect(migrateStep()?.env?.DATABASE_URL).toBe("${{ secrets.DEVELOP_DATABASE_URL }}")
    expect(JSON.stringify(job)).not.toContain("NEON_DATABASE_URL")
    expect(job.environment).toBeUndefined()
  })

  describe("DEVELOP_DATABASE_URL が本番を指していないかの確認 (#139)", () => {
    const step = () => job.steps.find((s) => s.name === "Check DEVELOP_DATABASE_URL is not production")
    const repoRoot = path.resolve(__dirname, "../..")
    const exec = (develop: string, fingerprint: string) =>
      spawnSync("bash", ["-e", "-c", step()?.run ?? ""], {
        cwd: repoRoot,
        env: { ...process.env, DEVELOP_URL: develop, PRODUCTION_FINGERPRINT: fingerprint },
        encoding: "utf-8",
      })
    const PROD = "postgresql://owner:secret-prod@ep-cool-name-123.ap-southeast-1.aws.neon.tech/neondb?sslmode=require"
    const DEV = "postgresql://owner:secret-dev@ep-other-name-456.ap-southeast-1.aws.neon.tech/neondb?sslmode=require"
    // 本番の「host/DB 名」の SHA-256（scripts/db_fingerprint.sh が出す値）
    const PROD_FP = createHash("sha256").update("ep-cool-name-123.ap-southeast-1.aws.neon.tech/neondb").digest("hex")

    it("checkout のあと migrate の前に、secret と変数を env で受け取って確かめる（式を run に埋め込まない）", () => {
      const index = job.steps.findIndex((s) => s.name === "Check DEVELOP_DATABASE_URL is not production")
      expect(index).toBeGreaterThan(job.steps.findIndex((s) => s.uses?.startsWith("actions/checkout@")))
      expect(index).toBeLessThan(job.steps.findIndex((s) => s.run?.includes("db:migrate")))
      expect(step()?.env).toEqual({
        DEVELOP_URL: "${{ secrets.DEVELOP_DATABASE_URL }}",
        PRODUCTION_FINGERPRINT: "${{ vars.PRODUCTION_DB_FINGERPRINT }}",
      })
      expect(step()?.run ?? "").not.toContain("${{")
    })

    it("別の DB（Neon の別ブランチ）なら通る", () => {
      expect(exec(DEV, PROD_FP).status).toBe(0)
    })

    it.each([
      ["同じ値", PROD],
      ["認証情報だけ違う", PROD.replace("secret-prod", "another-password")],
      ["クエリ文字列だけ違う", PROD.replace("?sslmode=require", "?sslmode=require&channel_binding=require")],
      ["接続プール（-pooler）の host", PROD.replace("ep-cool-name-123.", "ep-cool-name-123-pooler.")],
      ["大文字小文字とポートだけ違う", PROD.replace("ep-cool-name-123.ap-southeast-1.aws.neon.tech", "EP-COOL-NAME-123.ap-southeast-1.aws.neon.tech:5432")],
    ])("本番と同じ DB（%s）なら、値を出さずに ::error で止まる", (_label, develop) => {
      const result = exec(develop, PROD_FP)
      expect(result.status).toBe(1)
      expect(result.stdout).toContain("::error title=DEVELOP_DATABASE_URL points to production::")
      // 接続文字列（ホスト名やパスワード）も fingerprint もログに出さない
      for (const secret of ["secret-prod", "another-password", "ep-cool-name", "EP-COOL-NAME", "neondb", PROD_FP]) {
        expect(result.stdout + result.stderr).not.toContain(secret)
      }
    })

    it("変数に紛れた空白や大文字は無視する（本番を指していれば止まる）", () => {
      expect(exec(PROD, ` ${PROD_FP.toUpperCase()}\n`).status).toBe(1)
    })

    it("クエリの値に @ が入っていても、host を取り違えない（本番を指していれば止まる）", () => {
      expect(exec(`${PROD}&options=@ep-other-name-456.ap-southeast-1.aws.neon.tech/neondb`, PROD_FP).status).toBe(1)
    })

    it("クエリの値に @ と本番の host が入っていても、別の DB なら通る", () => {
      expect(exec(`${DEV}&options=@ep-cool-name-123.ap-southeast-1.aws.neon.tech/neondb`, PROD_FP).status).toBe(0)
    })

    it.each([["末尾の改行", `${PROD.replace("?sslmode=require", "")}\n`], ["前後の空白", `  ${PROD.replace("?sslmode=require", "")}  `]])(
      "secret に紛れた空白（%s）は無視する（本番を指していれば止まる）",
      (_label, develop) => {
        expect(exec(develop, PROD_FP).status).toBe(1)
      }
    )

    it("DB 名の末尾の / は無視する（本番を指していれば止まる）", () => {
      expect(exec(PROD.replace("/neondb?", "/neondb/?"), PROD_FP).status).toBe(1)
    })

    it("同じ host でも DB 名が違えば通る", () => {
      expect(exec(PROD.replace("/neondb?", "/develop?"), PROD_FP).status).toBe(0)
    })

    it.each([
      ["sha256sum の出力そのまま", `${PROD_FP}  -`],
      ["本番の URL", PROD],
      ["短すぎる", PROD_FP.slice(0, 63)],
    ])("本番の fingerprint の変数の形が違う（%s）なら、値を出さずに ::error で止まる", (_label, fp) => {
      const result = exec(PROD, fp)
      expect(result.status).toBe(1)
      expect(result.stdout).toContain("::error title=PRODUCTION_DB_FINGERPRINT is malformed::")
      for (const secret of ["secret-prod", "ep-cool-name", PROD_FP.slice(0, 16)]) {
        expect(result.stdout + result.stderr).not.toContain(secret)
      }
    })

    it.each([["空", ""], ["空白だけ", "  \n"]])("本番の fingerprint の変数が%sなら、確かめられないので ::error で止まる", (_label, fp) => {
      const result = exec(DEV, fp)
      expect(result.status).toBe(1)
      expect(result.stdout).toContain("::error title=PRODUCTION_DB_FINGERPRINT is not set::")
    })
  })

  it("secret が未設定なら、migrate の前に明確なメッセージで失敗する", () => {
    const check = job.steps.findIndex((s) => s.env?.DATABASE_URL === "${{ secrets.DEVELOP_DATABASE_URL }}" && !s.run?.includes("db:migrate"))
    expect(check).toBeGreaterThanOrEqual(0)
    expect(check).toBeLessThan(job.steps.findIndex((s) => s.run?.includes("db:migrate")))
    const run = job.steps[check].run ?? ""
    expect(run).toContain('-z "$DATABASE_URL"')
    expect(run).toContain("DEVELOP_DATABASE_URL")
    expect(run).toContain("exit 1")
  })

  it("確認のスクリプトは、secret が空なら失敗してメッセージを出し、設定されていれば通る", () => {
    const run = job.steps.find((s) => s.name === "Check DEVELOP_DATABASE_URL")?.run ?? ""
    const exec = (value: string) =>
      spawnSync("bash", ["-e", "-c", run], { env: { ...process.env, DATABASE_URL: value }, encoding: "utf-8" })
    const missing = exec("")
    expect(missing.status).toBe(1)
    expect(missing.stdout).toContain("::error title=DEVELOP_DATABASE_URL is not set::")
    expect(exec("postgresql://u:p@host/db").status).toBe(0)
  })

  it("変更の有無で判定せず毎回 db:migrate を実行する", () => {
    expect(job.steps.some((s) => s.uses?.startsWith("dorny/paths-filter"))).toBe(false)
    expect(migrateStep()?.if).toBeUndefined()
  })

  it("npm ci と db:migrate だけを行う（Test・Build は PR で確認済み）", () => {
    const runs = job.steps.map((s) => s.run ?? "").join("\n")
    expect(runs).toContain("npm ci")
    expect(runs).toContain("npm run db:migrate")
    expect(runs).not.toContain("npm run build")
    expect(runs).not.toContain("test")
  })
})

describe("CI の起動条件", () => {
  it("main 向けの PR と、release.yml からの呼び出しだけで動く（main に入ったときは動かさない）。paths では絞らない（docs だけの PR にも必須チェックが付くように）", () => {
    expect(workflow.on).toEqual({ pull_request: { branches: ["main"] }, workflow_call: null })
  })

  it("動くときは、必須のチェックを飛ばさずに全部流す", () => {
    expect(Object.keys(workflow.jobs)).toEqual(["test", "build", "scripts", "e2e-shard", "e2e"])
    // 条件を付けると、飛ばされたチェックが通ったことになる
    for (const name of ["test", "build", "scripts", "e2e-shard"]) expect(workflow.jobs[name].if, name).toBeUndefined()
  })

  it.each(["sw-e2e.yml", "trivy.yml"])("%s も main だけを対象にする", (file) => {
    const { on } = readWorkflow(file)
    for (const trigger of [on.push, on.pull_request]) {
      if (trigger) expect(trigger.branches).toEqual(["main"])
    }
    expect(on.pull_request).toBeDefined()
  })
})

describe("CI ワークフロー全体の設定", () => {
  it("GITHUB_TOKEN の権限を contents: read に絞る", () => {
    expect(workflow.permissions).toEqual({ contents: "read" })
  })

  it("secret も書き込みの権限も持たない（release.yml の ci の権限を超えると、リリースが起動しない）", () => {
    expect(JSON.stringify(workflow)).not.toContain("secrets.")
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const [scope, access] of Object.entries(job.permissions ?? {})) {
        expect(`${scope}: ${access}`, name).toBe("contents: read")
      }
    }
  })

  it("同じ PR の古い実行を止める（取り消してはいけない migrate は、ここに置かない）", () => {
    expect(workflow.concurrency).toEqual({ group: "ci-${{ github.ref }}", "cancel-in-progress": true })
    const migrates = Object.values(workflow.jobs).flatMap((j) => j.steps).filter((s) => s.run?.includes("db:migrate"))
    for (const step of migrates) expect(step.env?.DATABASE_URL ?? "@localhost").toMatch(/@(127\.0\.0\.1|localhost)/)
  })
})

describe("SW ライフサイクル E2E のワークフロー（sw-e2e.yml）", () => {
  const swWorkflow = parse(
    readFileSync(
      path.resolve(__dirname, "../../.github/workflows/sw-e2e.yml"),
      "utf-8"
    )
  ) as {
    on: {
      pull_request?: { paths?: string[] }
      push?: unknown
      workflow_dispatch?: unknown
    }
    jobs: Record<string, Job>
  }

  it("SW 関連のファイルが変わった PR と手動実行のときだけ動く（push や全 PR では動かない）", () => {
    expect(swWorkflow.on.push).toBeUndefined()
    expect(swWorkflow.on).toHaveProperty("workflow_dispatch")
    const paths = swWorkflow.on.pull_request?.paths ?? []
    for (const p of [
      "src/app/sw*.ts",
      "src/lib/sw/**",
      "src/components/pwa/**",
      "src/app/serwist/**",
      "next.config.ts",
      "playwright.config.ts",
      "src/hooks/useServiceWorkerUpdate.ts",
      "src/app/api/version/**",
      "src/app/layout.tsx",
    ]) {
      expect(paths).toContain(p)
    }
  })

  it("package.json と package-lock.json の変更だけでは動かさない（依存の更新ごとに 5〜7 分かかるため。手動実行は残す）", () => {
    const paths = swWorkflow.on.pull_request?.paths ?? []
    expect(paths).not.toContain("package.json")
    expect(paths).not.toContain("package-lock.json")
    expect(swWorkflow.on).toHaveProperty("workflow_dispatch")
  })

  it("npm run test:e2e:sw-lifecycle を実行し、タイムアウトと OS 固定がある", () => {
    const job = Object.values(swWorkflow.jobs)[0]
    expect(job.steps.some((s) => s.run?.includes("test:e2e:sw-lifecycle"))).toBe(true)
    expect(job["timeout-minutes"]).toBeGreaterThan(0)
    expect(job["runs-on"]).toMatch(/^ubuntu-\d{2}\.\d{2}$/)
  })
})

describe("本番の接続文字列を読めるジョブ（#139 #164）", () => {
  const dir = path.resolve(__dirname, "../../.github/workflows")
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))

  it("secrets.NEON_DATABASE_URL を読むのは、承認つきの production 環境のジョブだけ", () => {
    const readers: string[] = []
    for (const file of files) {
      const text = readFileSync(path.join(dir, file), "utf-8")
      // ジョブの外（ワークフローの env など）からは読まない
      const wf = parse(text) as Workflow & { env?: unknown }
      expect(JSON.stringify(wf.env ?? {})).not.toContain("NEON_DATABASE_URL")
      for (const [name, job] of Object.entries(wf.jobs)) {
        if (!/secrets\.NEON_DATABASE_URL/.test(JSON.stringify(job))) continue
        readers.push(`${file}:${name}`)
        expect(job.environment, `${file}:${name}`).toBe("production")
      }
      // secrets: inherit で、呼び出す先のワークフローに丸ごと渡さない
      expect(text).not.toMatch(/secrets:\s*inherit/)
    }
    expect(readers.sort()).toEqual(["release.yml:migrate"])
  })

  it("checkout は認証情報を残さない（後の step で git の資格情報を使わない）", () => {
    for (const file of files) {
      const checkouts = Object.values(readWorkflow(file).jobs)
        .flatMap((job) => job.steps ?? [])
        .filter((s) => s.uses?.startsWith("actions/checkout@")) as (Step & { with?: Record<string, unknown> })[]
      for (const step of checkouts) expect(step.with?.["persist-credentials"], file).toBe(false)
    }
  })

  it("production 環境を使うのも、リリースの migrate だけ", () => {
    const users = files.flatMap((file) =>
      Object.entries(readWorkflow(file).jobs)
        .filter(([, job]) => job.environment)
        .map(([name]) => `${file}:${name}`),
    )
    expect(users).toEqual(["release.yml:migrate"])
  })
})

describe("タグでのリリース（release.yml）(#460)", () => {
  const release = parse(
    readFileSync(path.resolve(__dirname, "../../.github/workflows/release.yml"), "utf-8"),
  ) as {
    on: Record<string, unknown>
    permissions: Record<string, string>
    concurrency: unknown
    jobs: Record<string, Job>
  }
  const { check, ci, migrate, deploy } = release.jobs

  it("v* のタグだけで動く", () => {
    expect(release.on).toEqual({ push: { tags: ["v*"] } })
  })

  it("タグの確認 → CI → migrate → デプロイの順で、前が失敗したら進まない", () => {
    expect(Object.keys(release.jobs)).toEqual(["check", "ci", "migrate", "deploy"])
    expect(ci.needs).toBe("check")
    expect(migrate.needs).toBe("ci")
    expect(deploy.needs).toEqual(["check", "migrate"])
    for (const job of [check, ci, migrate, deploy]) expect(job.if).toBeUndefined()
  })

  it("タグの確認は、main と production を比べられるよう全履歴を取り、タグの名前を渡して行う", () => {
    const checkout = check.steps.find((s) => s.uses?.startsWith("actions/checkout@")) as Step & {
      with?: Record<string, unknown>
    }
    expect(checkout.with).toEqual({ "fetch-depth": 0, "persist-credentials": false })
    expect(check.steps.at(-1)?.run).toBe('bash scripts/release_check.sh "$GITHUB_REF_NAME" HEAD')
  })

  it("Vercel は production と develop だけをデプロイする（main を出すと、本番ブランチを替えたときに本番の DB につながるおそれがある）", () => {
    const vercel = JSON.parse(readFileSync(path.resolve(__dirname, "../../vercel.json"), "utf-8"))
    expect(vercel.git.deploymentEnabled).toEqual({ "**": false, production: true, develop: true })
  })

  it("ci.yml を呼び、secret は渡さない", () => {
    expect(ci.uses).toBe("./.github/workflows/ci.yml")
    expect(ci).not.toHaveProperty("secrets")
    expect(workflow.on).toHaveProperty("workflow_call")
  })

  it("migrate の前に、secret が空なら明確なメッセージで止まり、設定されていれば通る", () => {
    const index = migrate.steps.findIndex((s) => s.name === "Check NEON_DATABASE_URL")
    expect(index).toBe(0)
    const exec = (value: string) =>
      spawnSync("bash", ["-e", "-c", migrate.steps[index].run ?? ""], {
        env: { ...process.env, DATABASE_URL: value },
        encoding: "utf-8",
      })
    const missing = exec("")
    expect(missing.status).toBe(1)
    expect(missing.stdout).toContain("::error title=NEON_DATABASE_URL is not set::")
    expect(exec("postgresql://u:p@host/db").status).toBe(0)
  })

  it("変更の有無で判定せず、毎回 db:migrate を実行する（適用済みの分は飛ばされる）", () => {
    const step = migrate.steps.find((s) => s.run?.includes("db:migrate"))
    expect(step?.env?.DATABASE_URL).toBe("${{ secrets.NEON_DATABASE_URL }}")
    expect(step?.if).toBeUndefined()
  })

  it("リリースの手順の文書に、守りにしているリポジトリの設定が書かれている", () => {
    const text = readFileSync(path.resolve(__dirname, "../../docs/operations/release.md"), "utf-8")
    for (const word of [
      "gh release create",
      "Required reviewers に amasok を付け",
      "使える ref を `v*` のタグだけに絞る",
      "リポジトリの secret に `NEON_DATABASE_URL` を置かない",
      "`PRODUCTION_DB_FINGERPRINT`",
    ]) {
      expect(text).toContain(word)
    }
  })

  it("migrate は承認つきの環境で、本番への migrate を 1 本ずつにする", () => {
    expect(migrate.environment).toBe("production")
    expect(migrate.concurrency).toEqual({ group: "migrate-production", "cancel-in-progress": false })
    expect(release.concurrency).toEqual({ group: "release", "cancel-in-progress": false })
  })

  it("書き込みの権限は、パッケージを入れない deploy だけに渡す", () => {
    expect(release.permissions).toEqual({ contents: "read" })
    expect(deploy.permissions).toEqual({ contents: "write" })
    for (const job of [check, ci, migrate]) expect(job.permissions?.contents ?? "read").toBe("read")
    expect(deploy.steps.some((s) => s.uses || /npm|npx/.test(s.run ?? ""))).toBe(false)
  })

  it("production ブランチは、確かめたコミットへ、前にだけ進める", () => {
    expect(deploy.env?.COMMIT).toBe("${{ needs.check.outputs.commit }}")
    expect(deploy.steps[0].run).toContain("git/refs/heads/production")
    expect(deploy.steps[0].run).toContain("-F force=false")
  })

  it("式を run に直接埋め込まない", () => {
    for (const job of [check, migrate, deploy]) {
      for (const step of job.steps) expect(step.run ?? "").not.toContain("${{")
    }
  })
})
