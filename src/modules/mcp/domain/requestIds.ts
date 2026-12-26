import type { McpRequestKey } from "@/modules/e2ee/domain/crypto"

/** キーの順をそろえる（書き方の違いで、別の要求にならないように） */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== "object") return value
  return Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, child]) => [key, canonical(child)])
}

/** 用途と番号から ID を作る。同じ要求の同じ用途と番号なら、いつも同じ ID になる */
export type RequestIds = (purpose: string, index?: number) => Promise<string>

/**
 * 書く道具の要求から、行と操作の ID（UUID の版 8）を作る（#304 の design の「二重の実行を防ぐ」）。
 * 同じトークン・道具・request_id・入力の呼び直しは同じ ID になり、sync.push が二重にしない。
 * ID から入力を推し量れないよう、鍵（deriveMcpRequestKey）のある HMAC で作る
 * @param input 検証を通した後の値
 */
export function createRequestIds(
  key: McpRequestKey,
  { tool, requestId, input }: { tool: string; requestId: string; input: unknown }
): RequestIds {
  return async (purpose, index = 0) => {
    const message = JSON.stringify([tool, requestId, canonical(input), index, purpose])
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message))).slice(0, 16)
    bytes[6] = (bytes[6] & 0x0f) | 0x80
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5")
  }
}
