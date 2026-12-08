import { afterEach, describe, it, expect, vi } from "vitest"
import { render } from "@testing-library/react"
import { TurnstileChallenge } from "../TurnstileChallenge"
import { TURNSTILE_DUMMY_TOKEN, TURNSTILE_TEST_SITE_KEY, type TurnstileApi } from "../useTurnstile"

describe("対話型の Turnstile（#61 A3b）", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("E2E のビルドでテスト用のサイトキーなら、スクリプトを読まずにすぐダミーのトークンを渡す", () => {
    vi.stubEnv("E2E_BUILD", "true")
    const onToken = vi.fn()
    render(<TurnstileChallenge siteKey={TURNSTILE_TEST_SITE_KEY} onToken={onToken} />)
    expect(onToken).toHaveBeenCalledWith(TURNSTILE_DUMMY_TOKEN)
    expect(document.querySelector('script[src*="challenges.cloudflare.com"]')).toBeNull()
  })

  it("ウィジェットがエラーになったら onError を呼ぶ", async () => {
    vi.stubEnv("E2E_BUILD", "false")
    const onError = vi.fn()
    window.turnstile = {
      render: (_el, options) => {
        options["error-callback"]()
        return "w1"
      },
      execute: () => {},
      reset: () => {},
      remove: () => {},
    }
    render(<TurnstileChallenge siteKey="0x4AAAAAAA-real-challenge-site" onToken={vi.fn()} onError={onError} />)
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    delete window.turnstile
  })

  it("本物のサイトキーなら、Turnstile のスクリプトを読み込み、すぐにはトークンを渡さない", () => {
    vi.stubEnv("E2E_BUILD", "false")
    const onToken = vi.fn()
    render(<TurnstileChallenge siteKey="0x4AAAAAAA-real-challenge-site" onToken={onToken} />)
    expect(onToken).not.toHaveBeenCalled()
    expect(document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]')).not.toBeNull()
  })

  it("対話型のウィジェットを常に見える設定で描き、利用者が確認を終えたらトークンを onToken に渡す", async () => {
    vi.stubEnv("E2E_BUILD", "false")
    const onToken = vi.fn()
    let options: Parameters<TurnstileApi["render"]>[1] | null = null
    window.turnstile = {
      render: (_el, o) => {
        options = o
        return "w2"
      },
      execute: () => {},
      reset: () => {},
      remove: () => {},
    }
    render(<TurnstileChallenge siteKey="0x4AAAAAAA-real-challenge-site" onToken={onToken} />)
    await vi.waitFor(() => expect(options).not.toBeNull())
    expect(options).toMatchObject({ sitekey: "0x4AAAAAAA-real-challenge-site", execution: "render", appearance: "always" })
    expect(onToken).not.toHaveBeenCalled()
    options!.callback("challenge-token")
    expect(onToken).toHaveBeenCalledWith("challenge-token")
    delete window.turnstile
  })

  it("トークンの期限切れでは onToken も onError も呼ばない（利用者がもう一度確認する）", async () => {
    vi.stubEnv("E2E_BUILD", "false")
    const onToken = vi.fn()
    const onError = vi.fn()
    let options: Parameters<TurnstileApi["render"]>[1] | null = null
    window.turnstile = {
      render: (_el, o) => {
        options = o
        return "w3"
      },
      execute: () => {},
      reset: () => {},
      remove: () => {},
    }
    render(<TurnstileChallenge siteKey="0x4AAAAAAA-real-challenge-site" onToken={onToken} onError={onError} />)
    await vi.waitFor(() => expect(options).not.toBeNull())
    options!["expired-callback"]()
    expect(onToken).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    delete window.turnstile
  })

  it("外したときにウィジェットを片付ける", async () => {
    vi.stubEnv("E2E_BUILD", "false")
    const remove = vi.fn()
    const renderWidget = vi.fn(() => "w4")
    window.turnstile = { render: renderWidget, execute: () => {}, reset: () => {}, remove }
    const { unmount } = render(<TurnstileChallenge siteKey="0x4AAAAAAA-real-challenge-site" onToken={vi.fn()} />)
    await vi.waitFor(() => expect(renderWidget).toHaveBeenCalled())
    unmount()
    expect(remove).toHaveBeenCalledWith("w4")
    delete window.turnstile
  })

  it("スクリプトを読み込めなければ onError を呼ぶ", async () => {
    vi.stubEnv("E2E_BUILD", "false")
    const onError = vi.fn()
    render(<TurnstileChallenge siteKey="0x4AAAAAAA-real-challenge-site" onToken={vi.fn()} onError={onError} />)
    const script = document.querySelector<HTMLScriptElement>('script[src*="challenges.cloudflare.com/turnstile"]')
    expect(script).not.toBeNull()
    script!.onerror!(new Event("error"))
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    document.querySelectorAll('script[src*="challenges.cloudflare.com/turnstile"]').forEach((s) => s.remove())
  })
})
