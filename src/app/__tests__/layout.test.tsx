import { describe, expect, it, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"

/**
 * ルートのレイアウトのステータスバーと viewport（#295）。
 * iOS で実際にステータスバーが透けることは jsdom では確かめられないので、実機で確かめる
 */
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

import RootLayout, { metadata, viewport } from "../layout"

describe("ルートのレイアウトのステータスバー", () => {
  it("ステータスバーは透ける形で画面は端まで描く", () => {
    const appleWebApp = metadata.appleWebApp as { statusBarStyle?: string }
    expect(appleWebApp.statusBarStyle).toBe("black-translucent")
    expect(metadata.other?.["apple-mobile-web-app-capable"]).toBe("yes")
    expect(viewport.viewportFit).toBe("cover")
    expect(viewport.maximumScale).toBe(1)
    expect(viewport.userScalable).toBe(false)
  })

  it("viewport に themeColor を置かない（ThemeProvider が meta を描く）", () => {
    expect(viewport).not.toHaveProperty("themeColor")
  })

  it("ステータスバーの裏にテーマの色の帯を置く", () => {
    const html = renderToStaticMarkup(<RootLayout>本文</RootLayout>)
    const doc = new DOMParser().parseFromString(html, "text/html")
    const backdrop = doc.querySelector('[data-testid="status-bar-backdrop"]')
    expect(backdrop).not.toBeNull()
    const classes = (backdrop?.getAttribute("class") ?? "").split(/\s+/)
    expect(classes).toEqual(
      expect.arrayContaining([
        "fixed",
        "top-0",
        "h-[env(safe-area-inset-top)]",
        "bg-[var(--theme-bar)]",
        "z-[55]",
        "pointer-events-none",
      ])
    )
    expect(backdrop?.getAttribute("aria-hidden")).toBe("true")
  })
})
