import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { createElement, useEffect } from "react"
import { act, render } from "@testing-library/react"
import {
  TURNSTILE_ACTION,
  TURNSTILE_DUMMY_TOKEN,
  TURNSTILE_SCRIPT_URL,
  TURNSTILE_TEST_SITE_KEY,
  turnstileChallengeSiteKey,
  turnstileSiteKey,
  useTurnstile,
  usesDummyTurnstile,
  type TurnstileApi,
} from "../useTurnstile"

const REAL_SITE_KEY = "0x4AAAAAAA-real-site"

type RenderOptions = Parameters<TurnstileApi["render"]>[1]

/** window.turnstile の代わり。render に渡された options を取っておき、テストからコールバックを呼べるようにする */
function fakeTurnstile() {
  const calls = { options: null as RenderOptions | null, container: null as HTMLElement | null }
  const api = {
    render: vi.fn((container: HTMLElement, options: RenderOptions) => {
      calls.container = container
      calls.options = options
      return "widget-1"
    }),
    execute: vi.fn(),
    reset: vi.fn(),
    remove: vi.fn(),
  }
  return { api, calls }
}

/** フックを本物の要素につないで動かす（containerRef が要素を指さないと render されないため） */
function mountHook(siteKey?: string) {
  const result: { getToken: (() => Promise<string | null>) | null } = { getToken: null }
  function Harness() {
    const { containerRef, getToken } = useTurnstile(siteKey)
    useEffect(() => {
      result.getToken = getToken
    }, [getToken])
    return createElement("div", { ref: containerRef, "data-testid": "turnstile" })
  }
  const view = render(createElement(Harness))
  return { result, ...view }
}

describe("非表示の Turnstile（#61 A3a 4.3）", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
    delete window.turnstile
    // 読み込みにいったスクリプトの要素を残さない（ほかのテストの数え方に響くため）
    document.head.querySelectorAll(`script[src="${TURNSTILE_SCRIPT_URL}"]`).forEach((s) => s.remove())
  })

  it("E2E のビルドでテスト用のサイトキーのときだけ、スクリプトを読まずにダミーのトークンを使う", () => {
    expect(usesDummyTurnstile(TURNSTILE_TEST_SITE_KEY, true)).toBe(true)
    expect(usesDummyTurnstile(TURNSTILE_TEST_SITE_KEY, false)).toBe(false)
    expect(usesDummyTurnstile(REAL_SITE_KEY, true)).toBe(false)
  })

  describe("サイトキー", () => {
    it("環境変数があればそれを使い、無ければ Cloudflare のテスト用のキーにする", () => {
      vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "")
      vi.stubEnv("NEXT_PUBLIC_TURNSTILE_CHALLENGE_SITE_KEY", "")
      expect(turnstileSiteKey()).toBe(TURNSTILE_TEST_SITE_KEY)
      expect(turnstileChallengeSiteKey()).toBe(TURNSTILE_TEST_SITE_KEY)

      vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "0x-invisible")
      vi.stubEnv("NEXT_PUBLIC_TURNSTILE_CHALLENGE_SITE_KEY", "0x-challenge")
      expect(turnstileSiteKey()).toBe("0x-invisible")
      expect(turnstileChallengeSiteKey()).toBe("0x-challenge")
    })
  })

  describe("useTurnstile", () => {
    beforeEach(() => {
      vi.stubEnv("E2E_BUILD", "false")
    })

    it("E2E のビルドでテスト用のキーなら、ウィジェットを作らずにダミーのトークンを返す", async () => {
      vi.stubEnv("E2E_BUILD", "true")
      const { api } = fakeTurnstile()
      window.turnstile = api
      const { result } = mountHook(TURNSTILE_TEST_SITE_KEY)
      await expect(result.getToken!()).resolves.toBe(TURNSTILE_DUMMY_TOKEN)
      expect(api.render).not.toHaveBeenCalled()
    })

    it("非表示のウィジェットを、送信のときだけ動く設定で要素に描く", async () => {
      const { api, calls } = fakeTurnstile()
      window.turnstile = api
      const { getByTestId } = mountHook(REAL_SITE_KEY)
      await vi.waitFor(() => expect(api.render).toHaveBeenCalledTimes(1))
      expect(calls.container).toBe(getByTestId("turnstile"))
      expect(calls.options).toMatchObject({
        sitekey: REAL_SITE_KEY,
        action: TURNSTILE_ACTION,
        execution: "execute",
        appearance: "interaction-only",
      })
    })

    it("getToken はウィジェットを reset してから execute し、callback のトークンを返す", async () => {
      const { api, calls } = fakeTurnstile()
      window.turnstile = api
      const { result } = mountHook(REAL_SITE_KEY)
      await vi.waitFor(() => expect(api.render).toHaveBeenCalled())

      const token = result.getToken!()
      expect(api.reset).toHaveBeenCalledWith("widget-1")
      expect(api.execute).toHaveBeenCalledWith("widget-1")
      expect(api.reset.mock.invocationCallOrder[0]).toBeLessThan(api.execute.mock.invocationCallOrder[0])
      calls.options!.callback("token-abc")
      await expect(token).resolves.toBe("token-abc")
    })

    it("ウィジェットがエラーになったら getToken は null を返す", async () => {
      const { api, calls } = fakeTurnstile()
      window.turnstile = api
      const { result } = mountHook(REAL_SITE_KEY)
      await vi.waitFor(() => expect(api.render).toHaveBeenCalled())

      const token = result.getToken!()
      calls.options!["error-callback"]()
      await expect(token).resolves.toBeNull()
    })

    it("トークンが期限切れになったら getToken は null を返す", async () => {
      const { api, calls } = fakeTurnstile()
      window.turnstile = api
      const { result } = mountHook(REAL_SITE_KEY)
      await vi.waitFor(() => expect(api.render).toHaveBeenCalled())

      const token = result.getToken!()
      calls.options!["expired-callback"]()
      await expect(token).resolves.toBeNull()
    })

    it("30 秒たってもトークンが来なければ null を返し、遅れて来たトークンは使わない", async () => {
      const { api, calls } = fakeTurnstile()
      window.turnstile = api
      const { result } = mountHook(REAL_SITE_KEY)
      await vi.waitFor(() => expect(api.render).toHaveBeenCalled())

      vi.useFakeTimers()
      const token = result.getToken!()
      await act(async () => {
        vi.advanceTimersByTime(30_000)
      })
      await expect(token).resolves.toBeNull()
      // 遅れて来たトークンは次の getToken に紛れ込まない
      calls.options!.callback("late-token")
      const next = result.getToken!()
      calls.options!.callback("fresh-token")
      await expect(next).resolves.toBe("fresh-token")
    })

    // 読み込みの途中から始めるテスト。読み込めたスクリプトはモジュールに残るので、読み込めるものを最後に置く
    describe("スクリプトを読み込んでいる間に getToken を呼ぶ（#425）", () => {
      const script = () => document.head.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT_URL}"]`)!

      it("読み込みに失敗したら null を返す", async () => {
        const { result } = mountHook(REAL_SITE_KEY)
        const token = result.getToken!()
        script().onerror!(new Event("error"))
        await expect(token).resolves.toBeNull()
      })

      it("読み込みも含めて 30 秒で null を返し、その後に読み込めても動かさない", async () => {
        vi.useFakeTimers()
        const { result } = mountHook(REAL_SITE_KEY)
        const token = result.getToken!()
        await vi.advanceTimersByTimeAsync(30_000)
        await expect(token).resolves.toBeNull()
        script().onerror!(new Event("error"))
      })

      it("待っている間に画面から外れたら null を返す", async () => {
        const { api } = fakeTurnstile()
        const { result, unmount } = mountHook(REAL_SITE_KEY)
        const token = result.getToken!()
        unmount()
        script().onerror!(new Event("error"))
        await expect(token).resolves.toBeNull()
        expect(api.render).not.toHaveBeenCalled()
      })

      it("ウィジェットができるまで待ってから、トークンを取る", async () => {
        const { api, calls } = fakeTurnstile()
        const { result } = mountHook(REAL_SITE_KEY)
        const token = result.getToken!()
        window.turnstile = api
        script().onload!(new Event("load"))
        await vi.waitFor(() => expect(api.execute).toHaveBeenCalledWith("widget-1"))
        calls.options!.callback("token-after-load")
        await expect(token).resolves.toBe("token-after-load")
      })
    })

    it("外したときにウィジェットを片付ける", async () => {
      const { api } = fakeTurnstile()
      window.turnstile = api
      const { unmount } = mountHook(REAL_SITE_KEY)
      await vi.waitFor(() => expect(api.render).toHaveBeenCalled())
      unmount()
      expect(api.remove).toHaveBeenCalledWith("widget-1")
    })
  })

  describe("loadTurnstileScript", () => {
    // scriptPromise はモジュールの中に残るので、テストごとに読み込み直す
    async function freshModule() {
      vi.resetModules()
      return import("../useTurnstile")
    }

    function scripts() {
      return document.head.querySelectorAll<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT_URL}"]`)
    }

    it("すでに読み込まれていれば、スクリプトを足さずにそれを返す", async () => {
      const { loadTurnstileScript } = await freshModule()
      const { api } = fakeTurnstile()
      window.turnstile = api
      await expect(loadTurnstileScript()).resolves.toBe(api)
      expect(scripts()).toHaveLength(0)
    })

    it("スクリプトを 1 回だけ足し、読み込めたら window.turnstile を返す", async () => {
      const { loadTurnstileScript } = await freshModule()
      const first = loadTurnstileScript()
      const second = loadTurnstileScript()
      expect(scripts()).toHaveLength(1)
      expect(scripts()[0].async).toBe(true)

      const { api } = fakeTurnstile()
      window.turnstile = api
      scripts()[0].onload!(new Event("load"))
      await expect(first).resolves.toBe(api)
      await expect(second).resolves.toBe(api)
    })

    it("読み込めても window.turnstile が無ければ失敗にする", async () => {
      const { loadTurnstileScript } = await freshModule()
      const loading = loadTurnstileScript()
      scripts()[0].onload!(new Event("load"))
      await expect(loading).rejects.toThrow("turnstile")
    })

    it("読み込みに失敗したら、次の呼び出しでもう一度読み込みにいく", async () => {
      const { loadTurnstileScript } = await freshModule()
      const failed = loadTurnstileScript()
      scripts()[0].onerror!(new Event("error"))
      await expect(failed).rejects.toThrow("turnstile")

      void loadTurnstileScript().catch(() => {})
      expect(scripts()).toHaveLength(2)
    })
  })
})
