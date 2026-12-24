import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

// vi.hoisted でモック関数を先に定義（vi.mockのホイストに対応）
const { mockLookup, mockRequestPinned } = vi.hoisted(() => ({
  mockLookup: vi.fn(),
  mockRequestPinned: vi.fn(),
}))

vi.mock("dns/promises", () => ({
  default: { lookup: mockLookup },
  lookup: mockLookup,
}))

// 検証済み IP に固定した HTTP リクエストをモック
vi.mock("../http-client", () => ({
  requestPinned: mockRequestPinned,
}))

import { Readable } from "stream"
import zlib from "zlib"
import { randomBytes } from "crypto"
import { GET } from "../route"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"

const mockFetch = mockRequestPinned

beforeEach(() => {
  vi.clearAllMocks()
  resetRateLimiters()
})

/** dns.lookup(host, { all: true }) の戻り値を組み立てるヘルパー */
function resolvedTo(address: string, family = 4) {
  return [{ address, family }]
}

function makeRequest(url: string): NextRequest {
  return new NextRequest(`http://localhost/api/ogp?url=${encodeURIComponent(url)}`)
}

/** requestPinned モックのレスポンス（IncomingMessage 相当）を組み立てるヘルパー */
function mockResponse(
  statusCode: number,
  headers: Record<string, string> = {},
  body = ""
) {
  return Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers })
}

function mockHtmlResponse(html: string, contentType = "text/html") {
  return mockResponse(200, { "content-type": contentType }, html)
}

describe("GET /api/ogp", () => {
  describe("URLバリデーション", () => {
    it("urlパラメータがない場合は400を返す", async () => {
      const req = new NextRequest("http://localhost/api/ogp")
      const res = await GET(req)
      expect(res.status).toBe(400)
    })

    it("不正なURLは400を返す", async () => {
      const req = makeRequest("not-a-url")
      const res = await GET(req)
      expect(res.status).toBe(400)
    })

    it("2048文字を超えるURLは取得せずに400を返す", async () => {
      const res = await GET(makeRequest(`https://example.com/${"a".repeat(2048)}`))
      expect(res.status).toBe(400)
      expect(mockLookup).not.toHaveBeenCalled()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it("http/https以外のスキームは400を返す", async () => {
      const req = makeRequest("ftp://example.com")
      const res = await GET(req)
      expect(res.status).toBe(400)
    })
  })

  describe("SSRF対策", () => {
    it("ループバックIP（127.0.0.1）は400を返す", async () => {
      mockLookup.mockResolvedValue(resolvedTo("127.0.0.1"))
      const req = makeRequest("http://localhost/secret")
      const res = await GET(req)
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error).toContain("Private IP")
    })

    it("プライベートIP（192.168.x.x）は400を返す", async () => {
      mockLookup.mockResolvedValue(resolvedTo("192.168.1.1"))
      const req = makeRequest("http://internal.local/")
      const res = await GET(req)
      expect(res.status).toBe(400)
    })

    it("プライベートIP（10.x.x.x）は400を返す", async () => {
      mockLookup.mockResolvedValue(resolvedTo("10.0.0.1"))
      const req = makeRequest("http://internal.example.com/")
      const res = await GET(req)
      expect(res.status).toBe(400)
    })
  })

  describe("OGP取得成功", () => {
    it("OGPタグが含まれるHTMLからデータを返す", async () => {
      mockLookup.mockResolvedValue(resolvedTo("93.184.216.34"))
      const html = `
        <html>
          <head>
            <meta property="og:title" content="Example Domain" />
            <meta property="og:description" content="This is an example." />
            <meta property="og:image" content="https://example.com/og.png" />
            <meta property="og:site_name" content="Example" />
          </head>
        </html>
      `
      mockFetch.mockResolvedValue(mockHtmlResponse(html, "text/html; charset=utf-8"))

      const req = makeRequest("https://example.com")
      const res = await GET(req)

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.title).toBe("Example Domain")
      expect(body.description).toBe("This is an example.")
      expect(body.image).toBe("https://example.com/og.png")
      expect(body.siteName).toBe("Example")
    })

    it("contentとpropertyの順番が逆でも正しくパースする", async () => {
      mockLookup.mockResolvedValue(resolvedTo("93.184.216.34"))
      const html = `
        <html>
          <head>
            <meta content="Reversed Order Title" property="og:title" />
          </head>
        </html>
      `
      mockFetch.mockResolvedValue(mockHtmlResponse(html))

      const req = makeRequest("https://example.com")
      const res = await GET(req)

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.title).toBe("Reversed Order Title")
    })
  })

  describe("エラーケース", () => {
    it("AmazonのURLは422を返す（OGP取得非対応）", async () => {
      mockLookup.mockResolvedValue(resolvedTo("52.119.168.1"))

      const req = makeRequest("https://www.amazon.co.jp/dp/B0DYNVL7B4")
      const res = await GET(req)
      expect(res.status).toBe(422)
    })

    it("amzn.asiaのURLも422を返す", async () => {
      mockLookup.mockResolvedValue(resolvedTo("52.119.168.1"))

      const req = makeRequest("https://amzn.asia/d/xxxxxxx")
      const res = await GET(req)
      expect(res.status).toBe(422)
    })

    it("メタ情報が何もないHTMLは422を返す", async () => {
      mockLookup.mockResolvedValue(resolvedTo("93.184.216.34"))
      const html = "<html><body>本文のみ</body></html>"
      mockFetch.mockResolvedValue(mockHtmlResponse(html))

      const req = makeRequest("https://example.com")
      const res = await GET(req)
      expect(res.status).toBe(422)
    })

    it("HTML以外のContent-Typeは422を返す", async () => {
      mockLookup.mockResolvedValue(resolvedTo("93.184.216.34"))
      mockFetch.mockResolvedValue(mockResponse(200, { "content-type": "application/json" }))

      const req = makeRequest("https://example.com/data.json")
      const res = await GET(req)
      expect(res.status).toBe(422)
    })

    it("フェッチが失敗した場合は422を返す", async () => {
      mockLookup.mockResolvedValue(resolvedTo("93.184.216.34"))
      mockFetch.mockResolvedValue(mockResponse(404))

      const req = makeRequest("https://example.com")
      const res = await GET(req)
      expect(res.status).toBe(422)
    })
  })
})

describe("GET /api/ogp: ログ (#299)", () => {
  const METHODS = ["log", "info", "warn", "error", "debug"] as const

  it.each<[string, () => void]>([
    ["成功", () => mockFetch.mockResolvedValue(mockHtmlResponse("<title>牛乳</title>"))],
    ["対象の 404", () => mockFetch.mockResolvedValue(mockResponse(404))],
    ["接続の失敗", () => mockFetch.mockRejectedValue(new Error("connect failed: https://shop.example.com/secret-item"))],
    ["名前解決の失敗", () => mockLookup.mockRejectedValue(new Error("ENOTFOUND shop.example.com"))],
  ])("%sのとき、調べた URL をログに出さない", async (_name, arrange) => {
    const spies = METHODS.map((method) => vi.spyOn(console, method).mockImplementation(() => {}))
    mockLookup.mockResolvedValue(resolvedTo("93.184.216.34"))
    arrange()
    await GET(makeRequest("https://shop.example.com/secret-item?q=milk"))
    const output = JSON.stringify(spies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String))))
    spies.forEach((spy) => spy.mockRestore())
    expect(output).not.toMatch(/shop\.example\.com|secret-item/)
  })
})

describe("GET /api/ogp: 読み込む大きさの上限", () => {
  /** 64KB ずつ流れてくる応答（実際のストリームに近づける） */
  function chunkedHtmlResponse(html: string) {
    const buf = Buffer.from(html)
    const chunks: Buffer[] = []
    for (let i = 0; i < buf.length; i += 64 * 1024) chunks.push(buf.subarray(i, i + 64 * 1024))
    return Object.assign(Readable.from(chunks), {
      statusCode: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })
  }

  const OG_TAGS = `<meta property="og:title" content="動画のタイトル"><meta property="og:image" content="https://i.ytimg.com/vi/x/hq.jpg">`

  it("<head> のスクリプトが大きく og タグが 800KB 付近にあるページ（YouTube）でも取得できる", async () => {
    mockLookup.mockResolvedValue(resolvedTo("142.250.196.110"))
    const script = `<script>var ytInitialData = "${"x".repeat(800 * 1024)}";</script>`
    mockFetch.mockResolvedValueOnce(chunkedHtmlResponse(`<html><head>${script}${OG_TAGS}</head><body></body></html>`))

    const res = await GET(makeRequest("https://www.youtube.com/watch?v=abc"))

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.title).toBe("動画のタイトル")
    expect(body.image).toBe("https://i.ytimg.com/vi/x/hq.jpg")
  })

  it("上限（2MiB）より後ろにある og タグは読まない", async () => {
    mockLookup.mockResolvedValue(resolvedTo("93.184.216.34"))
    const padding = "x".repeat(2 * 1024 * 1024)
    mockFetch.mockResolvedValueOnce(chunkedHtmlResponse(`<html><head><script>${padding}</script>${OG_TAGS}</head></html>`))

    const res = await GET(makeRequest("https://example.com/huge"))

    expect(res.status).toBe(422)
  })
})

describe("GET /api/ogp: 圧縮された応答", () => {
  const HTML = `<html><head><meta property="og:title" content="圧縮されたページ"></head><body></body></html>`

  function encodedResponse(body: Buffer, encoding: string) {
    return Object.assign(Readable.from([body]), {
      statusCode: 200,
      headers: { "content-type": "text/html", "content-encoding": encoding },
    })
  }

  beforeEach(() => {
    mockLookup.mockResolvedValue(resolvedTo("93.184.216.34"))
  })

  it("圧縮を受け付ける Accept-Encoding を送る（identity だけだと応答しないサイトがある）", async () => {
    mockFetch.mockResolvedValueOnce(mockHtmlResponse(HTML))

    await GET(makeRequest("https://example.com/"))

    const options = mockFetch.mock.calls[0][2] as { headers: Record<string, string> }
    expect(options.headers["Accept-Encoding"]).toBe("gzip, br")
  })

  it.each([
    ["gzip", zlib.gzipSync(HTML)],
    ["x-gzip", zlib.gzipSync(HTML)],
    ["br", zlib.brotliCompressSync(HTML)],
  ])("Content-Encoding: %s の応答を展開して OGP を返す", async (encoding, body) => {
    mockFetch.mockResolvedValueOnce(encodedResponse(body, encoding))

    const res = await GET(makeRequest("https://example.com/"))

    expect(res.status).toBe(200)
    expect((await res.json()).title).toBe("圧縮されたページ")
  })

  it.each([
    ["gzip", "createGunzip", (b: Buffer) => zlib.gzipSync(b)],
    [
      "br",
      "createBrotliDecompress",
      (b: Buffer) =>
        zlib.brotliCompressSync(b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }),
    ],
  ] as const)(
    "展開すると巨大になる %s の応答（zip bomb）は、展開後 2MiB で読むのも展開もやめる",
    async (encoding, factory, compress) => {
      // 64MiB の空白を圧縮すると、gzip で数十 KB、br ではさらに小さくなる。og タグは上限より後ろにあるので読まれない
      const bomb = compress(
        Buffer.concat([Buffer.from("<html><head>"), Buffer.alloc(64 * 1024 * 1024, " "), Buffer.from(HTML)])
      )
      mockFetch.mockResolvedValueOnce(encodedResponse(bomb, encoding))
      // decoder が実際に出力した量を数える（読むのをやめた後に展開が続いていないこと）
      const inflated: number[] = []
      let closed: Promise<unknown> | undefined
      const original = zlib[factory] as (...args: unknown[]) => import("stream").Transform
      const spy = vi.spyOn(zlib, factory).mockImplementation(((...args: unknown[]) => {
        const stream = original(...args)
        closed = new Promise((resolve) => stream.once("close", resolve))
        stream.on("data", (chunk: Buffer) => inflated.push(chunk.byteLength))
        return stream
      }) as never)

      const res = await GET(makeRequest("https://example.com/bomb"))
      // 応答の後も展開が続いていれば、その分も数えられるように、decoder が閉じてから数える（途中でやめなければ、最後まで展開して閉じる）
      expect(closed).toBeDefined()
      await closed
      spy.mockRestore()

      expect(res.status).toBe(422)
      const total = inflated.reduce((a, b) => a + b, 0)
      expect(total).toBeGreaterThanOrEqual(2 * 1024 * 1024)
      expect(total).toBeLessThan(4 * 1024 * 1024)
    }
  )

  it.each([["GZIP"], [" gzip "], ["Br"], ["X-GZIP"]])(
    "Content-Encoding の大文字小文字と前後の空白は区別しない（%j）",
    async (encoding) => {
      const body = encoding.trim().toLowerCase() === "br" ? zlib.brotliCompressSync(HTML) : zlib.gzipSync(HTML)
      mockFetch.mockResolvedValueOnce(encodedResponse(body, encoding))

      const res = await GET(makeRequest("https://example.com/"))

      expect(res.status).toBe(200)
      expect((await res.json()).title).toBe("圧縮されたページ")
    }
  )

  it.each([
    ["gzip", (b: Buffer) => zlib.gzipSync(b)],
    ["br", (b: Buffer) => zlib.brotliCompressSync(b)],
  ])("途中で切れた %s のデータは、展開できたところまでで解析する", async (encoding, compress) => {
    // og タグの後ろに長い本文（縮みにくい乱数）を付けてから圧縮し、末尾を落とす
    const filler = randomBytes(200 * 1024).toString("base64")
    const full = compress(Buffer.from(`${HTML.replace("</head>", "")}<p>${filler}</p>`))
    const truncated = full.subarray(0, Math.floor(full.length / 2))
    mockFetch.mockResolvedValueOnce(encodedResponse(truncated, encoding))

    const res = await GET(makeRequest("https://example.com/"))

    expect(res.status).toBe(200)
    expect((await res.json()).title).toBe("圧縮されたページ")
  })

  it("空の gzip メンバーが続く応答も、続けて展開する", async () => {
    const body = Buffer.concat([zlib.gzipSync(""), zlib.gzipSync(HTML), zlib.gzipSync("")])
    mockFetch.mockResolvedValueOnce(encodedResponse(body, "gzip"))

    const res = await GET(makeRequest("https://example.com/"))

    expect(res.status).toBe(200)
    expect((await res.json()).title).toBe("圧縮されたページ")
  })

  it.each([["deflate"], ["gzip, br"], ["gzip,gzip"]])(
    "送っていない圧縮方式や重ねがけ（%j）は 422 を返す",
    async (encoding) => {
      mockFetch.mockResolvedValueOnce(encodedResponse(zlib.gzipSync(HTML), encoding))

      const res = await GET(makeRequest("https://example.com/"))

      expect(res.status).toBe(422)
    }
  )

  it("壊れた圧縮データは 422 を返す", async () => {
    mockFetch.mockResolvedValueOnce(encodedResponse(Buffer.from("not gzip data"), "gzip"))

    const res = await GET(makeRequest("https://example.com/"))

    expect(res.status).toBe(422)
  })

  it("送っていない圧縮方式（zstd）は 422 を返す", async () => {
    mockFetch.mockResolvedValueOnce(encodedResponse(Buffer.from(HTML), "zstd"))

    const res = await GET(makeRequest("https://example.com/"))

    expect(res.status).toBe(422)
  })
})

describe("GET /api/ogp: 画像ファイルを直接指す URL (#140)", () => {
  const IMAGE_URL = "https://scienceportal.jst.go.jp/wp-content/uploads/20250828_n01_01.jpg"

  /** 本文が読まれたかを記録する画像の応答 */
  function imageResponse(contentType: string) {
    const stream = Readable.from([Buffer.alloc(1024, 0xff)])
    const read = vi.spyOn(stream, "read")
    const destroy = vi.spyOn(stream, "destroy")
    return {
      response: Object.assign(stream, { statusCode: 200, headers: { "content-type": contentType } }),
      read,
      destroy,
    }
  }

  beforeEach(() => {
    mockLookup.mockResolvedValue(resolvedTo("93.184.216.34"))
  })

  it.each([["image/jpeg"], ["image/png"], ["image/webp"], ["image/gif"]])(
    "%s は本文を読まずに、最終 URL を image、ファイル名を title にして返す",
    async (contentType) => {
      const { response, read, destroy } = imageResponse(contentType)
      mockFetch.mockResolvedValueOnce(response)

      const res = await GET(makeRequest(IMAGE_URL))

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        url: IMAGE_URL,
        image: IMAGE_URL,
        title: "20250828_n01_01.jpg",
      })
      expect(read).not.toHaveBeenCalled()
      expect(destroy).toHaveBeenCalled()
    }
  )

  it.each([["IMAGE/JPEG"], ["image/png; charset=binary"], [" image/webp "]])(
    "Content-Type の大文字・引数・空白は区別しない（%j）",
    async (contentType) => {
      mockFetch.mockResolvedValueOnce(imageResponse(contentType).response)

      const res = await GET(makeRequest(IMAGE_URL))

      expect(res.status).toBe(200)
      expect((await res.json()).image).toBe(IMAGE_URL)
    }
  )

  it("リダイレクトした先の画像は、最終 URL を image にし、各ホップで名前解決して検証する", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse(302, { location: "https://cdn.example/img/a%20b.png" }))
    mockFetch.mockResolvedValueOnce(imageResponse("image/png").response)

    const res = await GET(makeRequest("https://short.example/x"))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      url: "https://short.example/x",
      image: "https://cdn.example/img/a%20b.png",
      title: "a b.png",
    })
    expect(mockLookup).toHaveBeenCalledWith("cdn.example", expect.anything())
  })

  it("リダイレクト先が内部 IP なら、画像でも 400 で接続しない", async () => {
    mockLookup.mockImplementation(async (host: string) =>
      resolvedTo(host === "internal.example" ? "10.0.0.5" : "93.184.216.34")
    )
    mockFetch.mockResolvedValueOnce(mockResponse(302, { location: "https://internal.example/a.jpg" }))

    const res = await GET(makeRequest("https://short.example/x"))

    expect(res.status).toBe(400)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it("パスにファイル名がなければ、ドメインを title にする", async () => {
    mockFetch.mockResolvedValueOnce(imageResponse("image/jpeg").response)

    const res = await GET(makeRequest("https://img.example/"))

    expect((await res.json()).title).toBe("img.example")
  })

  it("デコードできないファイル名は、そのまま title にする", async () => {
    mockFetch.mockResolvedValueOnce(imageResponse("image/jpeg").response)

    const res = await GET(makeRequest("https://img.example/%E0%A4%A.jpg"))

    expect((await res.json()).title).toBe("%E0%A4%A.jpg")
  })

  it("最終 URL が http の画像は 422（http の画像は表示しない）", async () => {
    mockFetch.mockResolvedValueOnce(imageResponse("image/jpeg").response)

    const res = await GET(makeRequest("http://img.example/a.jpg"))

    expect(res.status).toBe(422)
  })

  it.each([["image/svg+xml"], ["image/avif"], ["image/x-icon"]])(
    "%s は対象外で 422 を返す",
    async (contentType) => {
      mockFetch.mockResolvedValueOnce(imageResponse(contentType).response)

      const res = await GET(makeRequest("https://img.example/a.svg"))

      expect(res.status).toBe(422)
    }
  )
})

describe("GET /api/ogp: UTF-8 以外の文字コード (#105)", () => {
  // 「日本語の商品」の Shift_JIS と EUC-JP のバイト列（Node には SJIS のエンコーダがないので直接書く）
  const SJIS = Buffer.from("93fa967b8cea82cc8fa49569", "hex")
  const EUCJP = Buffer.from("c6fccbdcb8eca4cebea6c9ca", "hex")
  const TITLE = "日本語の商品"

  /** <head> の中に og:title を置いた HTML（title だけを指定の文字コードのバイト列にする） */
  function html(titleBytes: Buffer, head = "") {
    return Buffer.concat([
      Buffer.from(`<html><head>${head}<meta property="og:title" content="`),
      titleBytes,
      Buffer.from(`"></head><body></body></html>`),
    ])
  }

  function bytesResponse(body: Buffer, contentType: string, extra: Record<string, string> = {}) {
    return Object.assign(Readable.from([body]), {
      statusCode: 200,
      headers: { "content-type": contentType, ...extra },
    })
  }

  async function titleOf(body: Buffer, contentType: string, extra: Record<string, string> = {}) {
    mockFetch.mockResolvedValueOnce(bytesResponse(body, contentType, extra))
    const res = await GET(makeRequest("https://example.co.jp/"))
    expect(res.status).toBe(200)
    return (await res.json()).title as string
  }

  beforeEach(() => {
    mockLookup.mockResolvedValue(resolvedTo("93.184.216.34"))
  })

  it.each([
    ["text/html; charset=Shift_JIS", SJIS],
    ["text/html; charset=\"shift_jis\"", SJIS],
    ["text/html;charset=windows-31j", SJIS],
    ["text/html; charset=EUC-JP", EUCJP],
  ])("Content-Type の charset（%s）でデコードする", async (contentType, bytes) => {
    expect(await titleOf(html(bytes), contentType)).toBe(TITLE)
  })

  it.each([
    ['<meta charset="Shift_JIS">', SJIS],
    ["<meta charset=shift_jis>", SJIS],
    ['<meta http-equiv="Content-Type" content="text/html; charset=EUC-JP">', EUCJP],
    ['<META HTTP-EQUIV="content-type" CONTENT="text/html;charset=x-sjis">', SJIS],
  ])("Content-Type に charset がなければ、<meta>（%s）でデコードする", async (meta, bytes) => {
    expect(await titleOf(html(bytes, meta), "text/html")).toBe(TITLE)
  })

  it("Content-Type の charset を <meta> より優先する", async () => {
    expect(await titleOf(html(SJIS, '<meta charset="utf-8">'), "text/html; charset=Shift_JIS")).toBe(TITLE)
  })

  it("UTF-8 の BOM があれば、charset の指定より優先して UTF-8 にする", async () => {
    const body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), html(Buffer.from(TITLE))])
    expect(await titleOf(body, "text/html; charset=Shift_JIS")).toBe(TITLE)
  })

  it.each([["text/html; charset=no-such-encoding"], ["text/html"]])(
    "指定がない・未知の文字コード（%s）は UTF-8 として読む",
    async (contentType) => {
      expect(await titleOf(html(Buffer.from(TITLE)), contentType)).toBe(TITLE)
    }
  )

  it("<meta> の utf-16 は UTF-8 として読む（HTML の仕様どおり。ASCII 互換のバイト列から見つけた指定なので）", async () => {
    expect(await titleOf(html(Buffer.from(TITLE), '<meta charset="utf-16">'), "text/html")).toBe(TITLE)
  })

  it("gzip で圧縮された Shift_JIS も、展開してからデコードする", async () => {
    const body = zlib.gzipSync(html(SJIS, '<meta charset="Shift_JIS">'))
    expect(await titleOf(body, "text/html", { "content-encoding": "gzip" })).toBe(TITLE)
  })
})
