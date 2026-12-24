/**
 * プッシュ通知の送り先の確かめ（#376 の design D7）。純粋関数だけを置く。
 * 送り先は端末から受け取る信用できない URL で、サーバーがそこへ要求を送るので、知られた配信元だけに絞る（SSRF を防ぐ）。
 * 登録するときと、送る直前の両方で通す
 */

export const MAX_PUSH_ENDPOINT_LENGTH = 2048

/** Chrome など・Firefox */
const PUSH_HOSTS: ReadonlySet<string> = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com"])
/** Safari・Edge（Windows）。ホストの前の部分は変わる */
const PUSH_HOST_SUFFIXES = [".push.apple.com", ".notify.windows.com"]

function isPushHost(host: string): boolean {
  return PUSH_HOSTS.has(host) || PUSH_HOST_SUFFIXES.some((suffix) => host.length > suffix.length && host.endsWith(suffix))
}

/**
 * 送ってよい送り先なら、書き方をそろえた URL を返す。そうでなければ null。
 * 文字列の一致ではなく、要求を送るときと同じ URL の読み方で解いてから見る
 */
export function parsePushEndpoint(value: string): URL | null {
  if (value.length > MAX_PUSH_ENDPOINT_LENGTH || value.includes("#") || !URL.canParse(value)) return null
  const url = new URL(value)
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null
  if (url.href.length > MAX_PUSH_ENDPOINT_LENGTH) return null
  return isPushHost(url.hostname) ? url : null
}
