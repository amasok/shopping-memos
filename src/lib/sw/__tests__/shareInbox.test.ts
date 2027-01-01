// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PASTE_LIMITS } from "@/shared/schemas/pasteLimits"
import { createShareInbox, isShareNavigation, SHARED_TEXT_TTL_MS } from "../shareInbox"

const ORIGIN = "https://example.com"
const share = (text: string) =>
  new Request(`${ORIGIN}/share`, { method: "POST", body: new URLSearchParams({ text }) })
const unreadable = { formData: () => Promise.reject(new TypeError("broken 牛乳")) }

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe("共有の受け箱（#493）", () => {
  it("受け取った文を 1 回だけ渡し、文の入らない固定の URL へ 303 で移す", async () => {
    const inbox = createShareInbox(ORIGIN)
    const response = await inbox.receive(share("牛乳\n卵"))
    expect(response.status).toBe(303)
    expect(response.headers.get("Location")).toBe(`${ORIGIN}/lists/paste?from=share`)
    expect(inbox.take()).toMatchObject({ text: expect.stringMatching(/^牛乳\r?\n卵$/), isClipped: false })
    expect(inbox.take()).toBeNull()
  })

  it("長すぎる文は先頭だけを持つ", async () => {
    const inbox = createShareInbox(ORIGIN)
    await inbox.receive(share("a".repeat(PASTE_LIMITS.textLength + 1)))
    const taken = inbox.take()
    expect(taken?.text).toHaveLength(PASTE_LIMITS.textLength)
    expect(taken).toMatchObject({ isClipped: true, isLastLineCut: true })
  })

  it("1 分までは渡し、過ぎたら渡さない", async () => {
    const inbox = createShareInbox(ORIGIN)
    await inbox.receive(share("牛乳"))
    vi.advanceTimersByTime(SHARED_TEXT_TTL_MS - 1)
    expect(inbox.take()?.text).toBe("牛乳")
    await inbox.receive(share("牛乳"))
    vi.advanceTimersByTime(SHARED_TEXT_TTL_MS + 1)
    expect(vi.getTimerCount()).toBe(0)
    expect(inbox.take()).toBeNull()
  })

  it("タイマーが遅れても、時刻で 1 分を確かめる", async () => {
    const inbox = createShareInbox(ORIGIN)
    await inbox.receive(share("牛乳"))
    vi.setSystemTime(Date.now() + SHARED_TEXT_TTL_MS + 1)
    expect(inbox.take()).toBeNull()
  })

  it("前の共有のタイマーで、後の共有の文を消さない", async () => {
    const inbox = createShareInbox(ORIGIN)
    await inbox.receive(share("牛乳"))
    vi.advanceTimersByTime(SHARED_TEXT_TTL_MS - 1000)
    await inbox.receive(share("卵"))
    vi.advanceTimersByTime(2000)
    expect(inbox.take()?.text).toBe("卵")
  })

  it("続けて共有すると、読み終わる順が入れ替わっても、後の文だけを渡す", async () => {
    const inbox = createShareInbox(ORIGIN)
    let finishFirst: (form: FormData) => void = () => {}
    const first = inbox.receive({ formData: () => new Promise((resolve) => (finishFirst = resolve)) })
    await inbox.receive(share("卵"))
    const form = new FormData()
    form.set("text", "牛乳")
    finishFirst(form)
    await first
    expect(inbox.take()?.text).toBe("卵")
  })

  it("読み取れない・文のない共有でも画面へ移し、前の文は捨て、コンソールに出さない", async () => {
    const log = [vi.spyOn(console, "error"), vi.spyOn(console, "log"), vi.spyOn(console, "warn")]
    const inbox = createShareInbox(ORIGIN)
    for (const request of [unreadable, share(""), new Request(`${ORIGIN}/share`, { method: "POST", body: new URLSearchParams({ title: "件名" }) })]) {
      await inbox.receive(share("前の文"))
      expect((await inbox.receive(request)).status).toBe(303)
      expect(inbox.take()).toBeNull()
    }
    for (const spy of log) expect(spy).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })
})

describe("共有の POST か", () => {
  const base = { method: "POST", mode: "navigate", destination: "document", url: `${ORIGIN}/share` } as const
  it("自分のオリジンの /share への画面の移動の POST だけを受ける", () => {
    expect(isShareNavigation(base, ORIGIN)).toBe(true)
    for (const other of [
      { method: "GET" },
      { mode: "cors" as const },
      { destination: "iframe" as const },
      { url: `${ORIGIN}/share/x` },
      { url: `${ORIGIN}/lists` },
      { url: "https://evil.example/share" },
    ]) {
      expect(isShareNavigation({ ...base, ...other }, ORIGIN), JSON.stringify(other)).toBe(false)
    }
  })
})
