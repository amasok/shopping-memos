import { describe, it, expect } from "vitest"
import { render, screen } from "@testing-library/react"
import { OnlineOnlyHint } from "../OnlineOnlyHint"

describe("OnlineOnlyHint（#62 O9 の D6）", () => {
  it("ヒントがあれば id 付きの文で出す（ボタンの aria-describedby から指す）", () => {
    render(
      <>
        <button aria-describedby="h1" disabled>
          作成
        </button>
        <OnlineOnlyHint id="h1" hint="オンラインのときに使えます" />
      </>
    )
    expect(screen.getByRole("button", { name: "作成" })).toHaveAccessibleDescription("オンラインのときに使えます")
  })

  it("ヒントが null なら何も出さない", () => {
    const { container } = render(<OnlineOnlyHint id="h1" hint={null} />)
    expect(container).toBeEmptyDOMElement()
  })
})
