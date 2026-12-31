import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { Component, type ComponentType, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ErrorPage from "../error"
import GlobalErrorPage from "../global-error"
import NotFoundPage from "../not-found"

const SECRET = "ひみつの商品"

/** Next.js と同じように、エラーの部品へ error と reset を渡す */
class Boundary extends Component<
  { fallback: ComponentType<{ error: Error & { digest?: string }; reset: () => void }>; children: ReactNode },
  { error: (Error & { digest?: string }) | null }
> {
  state = { error: null }
  static getDerivedStateFromError(error: Error) {
    return { error: Object.assign(error, { digest: "digest-123" }) }
  }
  render() {
    const Fallback = this.props.fallback
    return this.state.error ? <Fallback error={this.state.error} reset={reset} /> : this.props.children
  }
}

function Broken(): ReactNode {
  throw new Error(`「${SECRET}」を描けない`)
}

const reset = vi.fn()
const reload = vi.fn()
const originalLocation = window.location

function openAt(pathname: string) {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...originalLocation, pathname, reload },
  })
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  reset.mockReset()
  reload.mockReset()
  Object.defineProperty(window, "location", { configurable: true, value: originalLocation })
})

describe("画面の描画に失敗したときの画面（#46）", () => {
  function renderBroken(pathname: string) {
    openAt(pathname)
    return render(
      <Boundary fallback={ErrorPage}>
        <Broken />
      </Boundary>
    )
  }

  it("描画に失敗した画面から読み込み直せる", () => {
    renderBroken("/lists")

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("画面を表示できませんでした")
    fireEvent.click(screen.getByRole("button", { name: "もう一度開く" }))

    expect(reload).toHaveBeenCalledTimes(1)
    expect(reset).not.toHaveBeenCalled()
  })

  it("描画に失敗した画面からホームに戻れる", () => {
    renderBroken("/lists")

    expect(screen.getByRole("link", { name: "ホームに戻る" })).toHaveAttribute("href", "/")
  })

  it("ホームで失敗したら「ホームに戻る」を出さない", () => {
    renderBroken("/")

    expect(screen.getByRole("button", { name: "もう一度開く" })).toBeInTheDocument()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("エラーの中身を画面に出さない", () => {
    const { container } = renderBroken("/lists")

    expect(screen.getByTestId("problem-screen")).toBeInTheDocument()
    expect(container.innerHTML).not.toContain(SECRET)
    expect(container.innerHTML).not.toContain("digest-123")
  })
})

describe("アプリの土台ごと失敗したときの画面（#46）", () => {
  it("レイアウトが失敗しても、読み込み直せる画面が出る", () => {
    openAt("/settings")
    render(
      <Boundary fallback={GlobalErrorPage}>
        <Broken />
      </Boundary>
    )

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("画面を表示できませんでした")
    fireEvent.click(screen.getByRole("button", { name: "もう一度開く" }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("日本語のページとして、スタイルのファイルなしで描ける", () => {
    const html = renderToStaticMarkup(<GlobalErrorPage />)

    expect(html).toContain('<html lang="ja">')
    expect(html).toContain("<title>画面を表示できませんでした</title>")
    expect(html).not.toContain("class=")
  })
})

describe("ない URL を開いたときの画面（#46）", () => {
  it("見つからないことと、ホームに戻るリンクを出す", () => {
    render(<NotFoundPage />)

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("ページが見つかりません")
    expect(screen.getByRole("link", { name: "ホームに戻る" })).toHaveAttribute("href", "/")
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })
})
