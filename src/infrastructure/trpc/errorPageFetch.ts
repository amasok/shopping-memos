/** ログインが要る Wi-Fi などが返す状態（Network Authentication Required）。サーバーには届いていない */
const NETWORK_AUTHENTICATION_REQUIRED = 511

/** サーバーの手前（ホスティングの障害のページなど）が返した、JSON でない 5xx か */
function isServerErrorPage({ status, headers }: Response): boolean {
  if (status < 500 || status === NETWORK_AUTHENTICATION_REQUIRED) return false
  return !headers.get("content-type")?.includes("json")
}

/**
 * tRPC のクライアントが使う fetch（#311）。
 * tRPC は、応答の本文が JSON でないと、HTTP の状態を付けずに失敗する。そのままだと通信の失敗と見分けられず、
 * 同期エンジンがオフラインとみなすので、JSON でない 5xx は、状態を保ったまま本文を空の JSON に替える。
 * 5xx でないページ（ログインが要る Wi-Fi の 200 など）は、サーバーに届いたと言えないので替えない
 */
export async function errorPageFetch(input: RequestInfo | URL | string, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init)
  if (!isServerErrorPage(response)) return response
  // Response.json() は Safari 16 にない
  return new Response("{}", {
    status: response.status,
    statusText: response.statusText,
    headers: { "content-type": "application/json" },
  })
}
