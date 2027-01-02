import { afterEach, describe, expect, it, vi } from "vitest"
import { appVersionLabel } from "@/lib/appEnv"
import { findReleaseTag, readReleaseTag } from "../releaseVersion"

const A = "a".repeat(40)
const B = "b".repeat(40)
const C = "c".repeat(40)
const output = [
  `${A}\trefs/tags/v1.9.0`,
  `${A}\trefs/tags/v1.10.0`,
  `${C}\trefs/tags/v1.11.0`,
  `${B}\trefs/tags/v1.11.0^{}`,
  `${C}\trefs/tags/test-tag`,
  "",
].join("\n")

afterEach(() => vi.restoreAllMocks())

describe("リリースのタグ", () => {
  it("コミットに付いたタグのうち、一番新しい番号を返す", () => {
    expect(findReleaseTag(output, A)).toBe("v1.10.0")
  })

  it("注釈付きのタグは、指しているコミットで見つける", () => {
    expect(findReleaseTag(output, B)).toBe("v1.11.0")
  })

  it("タグのないコミットと、vX.Y.Z でないタグは空にする", () => {
    expect(findReleaseTag(output, "d".repeat(40))).toBe("")
    expect(findReleaseTag(`${A}\trefs/tags/v1.0.0-<b>`, A)).toBe("")
  })

  it("本番のビルドのときだけタグを読む", () => {
    const listTags = vi.fn(() => output)
    expect(readReleaseTag({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_SHA: A }, listTags)).toBe("")
    expect(readReleaseTag({}, listTags)).toBe("")
    expect(listTags).not.toHaveBeenCalled()
    expect(readReleaseTag({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_SHA: A }, listTags)).toBe("v1.10.0")
  })

  it("タグを読めなくても、ビルドを止めない", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const fail = () => {
      throw new Error("network")
    }
    expect(readReleaseTag({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_SHA: A }, fail)).toBe("")
  })
})

describe("画面に出す版", () => {
  it("タグ、なければコミットの先頭、どちらもなければ開発版", () => {
    expect(appVersionLabel("v1.5.1", A)).toBe("v1.5.1")
    expect(appVersionLabel("", A)).toBe("aaaaaaa")
    expect(appVersionLabel("", "dev")).toBe("開発版")
    expect(appVersionLabel(undefined, undefined)).toBe("開発版")
  })
})
