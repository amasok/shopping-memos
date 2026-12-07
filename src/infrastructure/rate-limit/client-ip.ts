/**
 * 送信元 IP の取り方と、回数のキーへのそろえ方（#239。design の D3）。
 */

/**
 * 送信元 IP を取る。Vercel が設定する `x-real-ip` → `x-vercel-forwarded-for` の先頭 → `unknown` の順。
 * クライアントが送れる `x-forwarded-for` は使わない（偽って数え先を替えられないように）。
 */
export function getClientIp(headers: Headers): string {
  const realIp = headers.get("x-real-ip")?.trim()
  if (realIp) return realIp
  const forwarded = headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim()
  return forwarded || "unknown"
}

const HEX_GROUP = /^[0-9a-f]{1,4}$/
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function ipv4ToGroups(v4: string): string[] | null {
  const m = IPV4.exec(v4)
  if (!m) return null
  const bytes = m.slice(1).map(Number)
  if (bytes.some((b) => b > 255)) return null
  return [((bytes[0] << 8) | bytes[1]).toString(16), ((bytes[2] << 8) | bytes[3]).toString(16)]
}

/** IPv6 を 8 つのグループ（先頭の 0 を落とした小文字）に展開する。形が崩れていれば null */
function expandIpv6(ip: string): string[] | null {
  const halves = ip.split("::")
  if (halves.length > 2) return null
  const parse = (part: string): string[] | null => {
    if (part === "") return []
    const groups = part.split(":")
    const last = groups[groups.length - 1]
    if (last.includes(".")) {
      const v4 = ipv4ToGroups(last)
      if (!v4) return null
      groups.splice(groups.length - 1, 1, ...v4)
    }
    return groups.every((g) => HEX_GROUP.test(g)) ? groups : null
  }
  const head = parse(halves[0])
  const tail = halves.length === 2 ? parse(halves[1]) : []
  if (!head || !tail) return null
  let groups: string[]
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length
    if (missing < 1) return null
    groups = [...head, ...Array<string>(missing).fill("0"), ...tail]
  } else {
    groups = head
  }
  if (groups.length !== 8) return null
  return groups.map((g) => parseInt(g, 16).toString(16))
}

/**
 * 回数のキーにする形にそろえる。IPv4 はそのまま、IPv6 は先頭の 64 ビット（/64）にする。
 * IPv4 射影アドレス（`::ffff:a.b.c.d`）は IPv4 として扱う。読めない値は小文字にしてそのまま使う。
 */
export function toRateLimitKey(ip: string): string {
  const value = ip.trim().toLowerCase()
  if (!value.includes(":")) return value
  const groups = expandIpv6(value.split("%")[0])
  if (!groups) return value
  if (groups.slice(0, 5).every((g) => g === "0") && groups[5] === "ffff") {
    const hi = parseInt(groups[6], 16)
    const lo = parseInt(groups[7], 16)
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join(".")
  }
  return `${groups.slice(0, 4).join(":")}::/64`
}
