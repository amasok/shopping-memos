import { SHARE_PATH, SHARED_PASTE_HREF } from "@/lib/routes"
import { clipPastedText, type ClippedText } from "@/shared/schemas/pasteLimits"

/**
 * ほかのアプリの「共有」で受け取った文の受け箱（#493。openspec の share-in）
 *
 * 文は Service Worker のメモリにだけ置き、画面に 1 回だけ渡す。平文を端末に残さないため、保存場所・URL・コンソールには書かない。
 * Service Worker が止まると文も消える（画面が、共有し直すよう出す）
 */

/** 画面から「受け取った文をください」と尋ねるメッセージ。答えは ClippedText か null */
export const TAKE_SHARED_TEXT_MESSAGE = "TAKE_SHARED_TEXT"

/** 受け取った文を持っておく時間 */
export const SHARED_TEXT_TTL_MS = 60_000

/**
 * 共有の POST か。画面の移動だけを受ける。
 * ほかのサイトのフォームからの POST とは見分けられない（画面が断りを出し、人が押すまで何も足さない）
 */
export function isShareNavigation(
  request: Pick<Request, "method" | "mode" | "destination" | "url">,
  origin: string
): boolean {
  if (request.method !== "POST" || request.mode !== "navigate" || request.destination !== "document") return false
  const url = new URL(request.url)
  return url.origin === origin && url.pathname === SHARE_PATH
}

export interface ShareInbox {
  /** 共有の POST を受け、画面へ移す応答を返す。読み取れなくても例外を投げない（投げると、ブラウザのエラーの画面になる） */
  receive(request: Pick<Request, "formData">): Promise<Response>
  /** 持っている文を渡して消す。なければ null */
  take(): ClippedText | null
}

async function readText(request: Pick<Request, "formData">): Promise<string> {
  try {
    const text = (await request.formData()).get("text")
    return typeof text === "string" ? text : ""
  } catch {
    return ""
  }
}

export function createShareInbox(origin: string): ShareInbox {
  let held: { shared: ClippedText; receivedAt: number } | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  /** 何番目の共有か。読み取りの終わる順が入れ替わっても、後の共有の文を残す */
  let latest = 0

  const clear = () => {
    clearTimeout(timer)
    held = null
  }

  return {
    async receive(request) {
      const turn = ++latest
      clear()
      const text = await readText(request)
      if (turn === latest && text !== "") {
        held = { shared: clipPastedText(text), receivedAt: Date.now() }
        timer = setTimeout(clear, SHARED_TEXT_TTL_MS)
      }
      // 移る先は固定の文字列。受け取った値から作らない
      return Response.redirect(new URL(SHARED_PASTE_HREF, origin).href, 303)
    },
    take() {
      // タイマーは遅れることがある（端末のスリープなど）ので、時刻でも確かめる
      const shared = held && Date.now() - held.receivedAt <= SHARED_TEXT_TTL_MS ? held.shared : null
      clear()
      return shared
    },
  }
}
