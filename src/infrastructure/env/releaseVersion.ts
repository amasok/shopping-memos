import { execFileSync } from "node:child_process"

const REPOSITORY_URL = "https://github.com/amasok/shopping-memos.git"
const TAG_LINE = /^([0-9a-f]{40})\trefs\/tags\/(v\d+\.\d+\.\d+)(?:\^\{\})?$/

/**
 * `git ls-remote --tags` の出力から、コミットに付いたリリースのタグ (vX.Y.Z) を探す。
 * 1 つのコミットにいくつも付いていれば、一番新しい番号にする
 */
export function findReleaseTag(lsRemoteOutput: string, commit: string): string {
  const tags = lsRemoteOutput
    .split("\n")
    .map((line) => TAG_LINE.exec(line.trim()))
    .filter((m) => m !== null && m[1] === commit)
    .map((m) => m![2])
  return tags.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1) ?? ""
}

function listRemoteTags(): string {
  return execFileSync("git", ["ls-remote", "--tags", REPOSITORY_URL], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  })
}

/**
 * 本番のビルドのときだけ、いまのコミットのタグを読む (next.config.ts から、ビルド時に 1 回だけ使う)。
 * Vercel のビルドは shallow clone でタグを持たないので、公開リポジトリに聞く。
 * 読めなくてもビルドは止めず、空にする (画面にはコミットの先頭が出る)
 */
export function readReleaseTag(
  env: Record<string, string | undefined>,
  listTags: () => string = listRemoteTags
): string {
  if (env.VERCEL_ENV !== "production" || !env.VERCEL_GIT_COMMIT_SHA) return ""
  try {
    return findReleaseTag(listTags(), env.VERCEL_GIT_COMMIT_SHA)
  } catch {
    console.warn("リリースのタグを読めませんでした。画面の版はコミットで出します")
    return ""
  }
}
