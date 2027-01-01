// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { build, type BuildOptions } from "esbuild"

const h = vi.hoisted(() => ({ options: null as unknown }))
vi.mock("@serwist/turbopack", () => ({
  createSerwistRoute: (options: unknown) => {
    h.options = options
    return {}
  },
}))

/** route.ts の設定で Service Worker を実際に組み立てる */
async function bundle(appEnv: string | undefined) {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", appEnv)
  vi.resetModules()
  await import("../serwist/[path]/route")
  const { swSrc, esbuildOptions } = h.options as { swSrc: string; esbuildOptions: BuildOptions }
  const result = await build({
    ...esbuildOptions,
    entryPoints: [swSrc],
    bundle: true,
    format: "esm",
    platform: "browser",
    minify: true,
    write: false,
  })
  return result.outputFiles[0].text
}

afterEach(() => vi.unstubAllEnvs())

describe("組み立てた Service Worker", () => {
  // Service Worker に process はないので、残っているとプッシュを受けたときに止まる
  it.each([["preview"], [""], [undefined]])("環境変数の読み取りが残らない（NEXT_PUBLIC_APP_ENV=%o）", async (appEnv) => {
    const code = await bundle(appEnv)
    expect(code).toContain("notificationclick")
    expect(code).not.toContain("process.env")
  })

  // 受け箱は上限の値だけを使う。limits.ts を読み込むと Zod が入り、10 倍以上の大きさになる（#493）
  it("Zod を含まない", async () => {
    const code = await bundle("")
    expect(code).toContain("TAKE_SHARED_TEXT")
    expect(code).not.toContain("ZodError")
  })
})
