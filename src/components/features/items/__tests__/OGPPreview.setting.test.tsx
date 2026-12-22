import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { OgpPreviewSetting } from "@/components/features/settings/OgpPreviewSetting"
import { OGP_PREVIEW_KEY, setOgpPreviewEnabled } from "@/hooks/useOgpPreviewEnabled"
import { OGPPreview } from "../OGPPreview"

/** 「URL のプレビューを表示する」の設定（#299 の 2.4） */
const URL_ITEM = "https://shop.example.com/item/1"
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  localStorage.clear()
  fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ url: URL_ITEM, title: "牛乳" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
  )
  vi.stubGlobal("fetch", fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setOgpPreviewEnabled(true)
})

const preview = (fallback: "link" | "none") => (
  <QueryClientProvider client={new QueryClient()}>
    <OgpPreviewSetting />
    <OGPPreview url={URL_ITEM} fallback={fallback} />
  </QueryClientProvider>
)

describe("プレビューを切ると /api/ogp を呼ばない", () => {
  it("詳しい画面では、要求を出さずに URL をリンクとして出す", async () => {
    localStorage.setItem(OGP_PREVIEW_KEY, "off")
    await act(async () => void render(preview("link")))
    expect(screen.getByTestId("ogp-link-fallback")).toHaveAttribute("href", URL_ITEM)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("一覧では、何も出さず要求も出さない", async () => {
    localStorage.setItem(OGP_PREVIEW_KEY, "off")
    await act(async () => void render(preview("none")))
    expect(screen.queryByTestId("ogp-link-fallback")).toBeNull()
    expect(screen.queryByTestId("ogp-preview")).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("既定では呼び、設定で切るとすぐに出なくなり、端末に覚える", async () => {
    render(preview("link"))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const toggle = screen.getByTestId("ogp-preview-toggle")
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    expect(toggle).not.toBeChecked()
    expect(localStorage.getItem(OGP_PREVIEW_KEY)).toBe("off")
    expect(screen.getByTestId("ogp-link-fallback")).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(localStorage.getItem(OGP_PREVIEW_KEY)).toBeNull()
  })

  it("保存できない端末でも、切ったら呼ばない", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("x", "QuotaExceededError")
    })
    setOgpPreviewEnabled(false)
    await act(async () => void render(preview("link")))
    expect(fetchMock).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })

  it("設定の分からないサーバーの描画では、呼ばない側にする", () => {
    expect(renderToString(preview("link"))).toContain("ogp-link-fallback")
  })
})
