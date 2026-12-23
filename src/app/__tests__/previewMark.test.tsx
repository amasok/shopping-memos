import { afterEach, describe, expect, it, vi } from "vitest"
import { existsSync } from "node:fs"
import path from "node:path"
import { renderToStaticMarkup } from "react-dom/server"

/** Preview のデプロイの見分け（#366） */
vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "font-geist-sans" }),
  Geist_Mono: () => ({ variable: "font-geist-mono" }),
}))
vi.mock("../globals.css", () => ({}))
vi.mock("../providers", () => ({
  Providers: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock("@/components/pwa/AppServiceWorker", () => ({
  AppServiceWorker: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

async function load(appEnv: string | undefined) {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", appEnv)
  vi.resetModules()
  const layout = await import("../layout")
  const manifest = (await import("../manifest")).default()
  const icons = layout.metadata.icons as { icon: string; apple: string }
  const html = renderToStaticMarkup(<layout.default>本文</layout.default>)
  const badge = new DOMParser().parseFromString(html, "text/html").querySelector('[data-testid="preview-badge"]')
  return { metadata: layout.metadata, manifest, icons, badge }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("Preview のデプロイの見分け", () => {
  it("Preview ではアイコンと名前が変わる", async () => {
    const { metadata, manifest, icons } = await load("preview")
    expect(metadata.title).toBe("買い物メモ DEV")
    expect(metadata.appleWebApp).toMatchObject({ title: "買い物メモ DEV" })
    expect(manifest.name).toBe("買い物メモ DEV")
    expect(manifest.short_name).toBe("買い物メモ DEV")
    const paths = [icons.icon, icons.apple, ...(manifest.icons ?? []).map((i) => i.src)]
    expect(paths).toHaveLength(4)
    for (const p of paths) {
      expect(p).toMatch(/^\/icons\/preview\//)
      expect(existsSync(path.join(process.cwd(), "public", p))).toBe(true)
    }
  })

  it("Preview では全画面に札が出て、タップを受けない", async () => {
    const { badge } = await load("preview")
    expect(badge?.textContent).toBe("DEV")
    const classes = (badge?.getAttribute("class") ?? "").split(/\s+/)
    expect(classes).toEqual(expect.arrayContaining(["fixed", "pointer-events-none"]))
  })

  it.each([[""], [undefined], ["production"]])("本番と手元（%s）では何も変わらない", async (appEnv) => {
    const { metadata, manifest, icons, badge } = await load(appEnv)
    expect(metadata.title).toBe("買い物メモ")
    expect(manifest.name).toBe("買い物メモ")
    expect(icons).toEqual({ icon: "/favicon.ico", apple: "/apple-touch-icon.png" })
    expect(manifest.icons?.map((i) => i.src)).toEqual(["/icons/icon-192x192.png", "/icons/icon-512x512.png"])
    for (const p of ["/favicon.ico", "/apple-touch-icon.png"]) {
      expect(existsSync(path.join(process.cwd(), "public", p))).toBe(true)
    }
    expect(badge).toBeNull()
  })
})
