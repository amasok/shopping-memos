// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { PASTE_LIMITS } from "@/shared/schemas/pasteLimits"
import { createShareInbox, isShareNavigation } from "../shareInbox"

/** 共有の受け箱の、順番の入れ替わりと意地悪な本文（#493） */
const ORIGIN = "https://example.com"
const post = (body: BodyInit, headers?: HeadersInit) => new Request(`${ORIGIN}/share`, { method: "POST", body, headers })
const share = (text: string) => post(new URLSearchParams({ text }))

/** 読み終える時をテストが決める共有 */
function slowShare(text: string) {
  const form = new FormData()
  form.set("text", text)
  let finish = () => {}
  const request = { formData: () => new Promise<FormData>((resolve) => (finish = () => resolve(form))) }
  return { request, finish: () => finish() }
}

afterEach(() => void vi.useRealTimers())

describe("読み終える順が入れ替わる", () => {
  it("後の共有が読み取れなくても、遅れて読み終えた前の文を出さない", async () => {
    const inbox = createShareInbox(ORIGIN)
    const first = slowShare("前の文")
    const pending = inbox.receive(first.request)
    await inbox.receive({ formData: () => Promise.reject(new TypeError("broken")) })
    first.finish()
    await pending
    expect(inbox.take()).toBeNull()
  })

  it("読み取りの途中で尋ねられても、読み終えた文は次に渡す", async () => {
    const inbox = createShareInbox(ORIGIN)
    const slow = slowShare("牛乳")
    const pending = inbox.receive(slow.request)
    expect(inbox.take()).toBeNull()
    slow.finish()
    await pending
    expect(inbox.take()?.text).toBe("牛乳")
  })

  it("読み取りに時間がかかっても、1 分は読み終えた時から数える", async () => {
    vi.useFakeTimers()
    const inbox = createShareInbox(ORIGIN)
    const slow = slowShare("牛乳")
    const pending = inbox.receive(slow.request)
    vi.advanceTimersByTime(120_000)
    slow.finish()
    await pending
    expect(inbox.take()?.text).toBe("牛乳")
  })
})

describe("意地悪な本文", () => {
  it("text がファイルの multipart は受け取らない", async () => {
    const inbox = createShareInbox(ORIGIN)
    const form = new FormData()
    form.set("text", new File(["牛乳"], "a.txt"))
    expect((await inbox.receive(post(form))).status).toBe(303)
    expect(inbox.take()).toBeNull()
  })

  it("大きな本文でも、持つのは先頭の 20,000 文字だけ", async () => {
    const inbox = createShareInbox(ORIGIN)
    await inbox.receive(share("牛乳\n".repeat(200_000)))
    const taken = inbox.take()
    expect(taken?.text).toHaveLength(PASTE_LIMITS.textLength)
    expect(taken?.isClipped).toBe(true)
  })

  it("本文に移り先のような値があっても、移る URL は変わらない", async () => {
    const inbox = createShareInbox(ORIGIN)
    const body = new URLSearchParams({ text: "https://evil.example/", url: "https://evil.example/", action: "//evil" })
    const response = await inbox.receive(post(body))
    expect(response.headers.get("Location")).toBe(`${ORIGIN}/lists/paste?from=share`)
  })

  it("クエリの付いた /share も端末で受け、似た名前のパスは受けない", () => {
    const base = { method: "POST", mode: "navigate", destination: "document" } as const
    expect(isShareNavigation({ ...base, url: `${ORIGIN}/share?x=1#y` }, ORIGIN)).toBe(true)
    for (const path of ["/shared", "/share.json", "/SHARE", "/api/share"]) {
      expect(isShareNavigation({ ...base, url: ORIGIN + path }, ORIGIN), path).toBe(false)
    }
  })
})
