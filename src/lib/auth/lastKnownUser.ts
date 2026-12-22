/**
 * 最後にログイン中だと確かめたユーザー（#62 O9。design の D1・D2）。
 *
 * localStorage の `lastKnownUser` に `{ id, name, email, verifiedAt }` だけを置く（avatar・セッションの値・トークンは置かない）。
 * オフラインで開き直したときのセッションの保持（"offline"）と、違うユーザーのログイン・セッション切れの判定に使う。
 * id は DB 名・Web Lock 名・pendingUserDbDeletion に使うので、読むときも書くときも形を確かめる
 */

export const LAST_KNOWN_USER_KEY = "lastKnownUser"

/** "offline" に使える、最後に確かめてからの長さ（ログインの有効期限と同じ 30 日。design の D1） */
export const OFFLINE_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** 時計のずれとして許す、未来の verifiedAt の幅 */
const FUTURE_SKEW_MS = 5 * 60 * 1000

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const MAX_NAME_LENGTH = 200
const MAX_EMAIL_LENGTH = 320

export interface LastKnownUser {
  id: string
  name: string
  email: string
  /** 最後にオンラインでセッションを確かめた時刻（epoch ミリ秒） */
  verifiedAt: number
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** ユーザーの ID として受け付ける形か（1〜64 文字の英数字と - _） */
export function isValidUserId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value)
}

function parse(value: unknown, now: number): LastKnownUser | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const { id, name, email, verifiedAt } = value as Record<string, unknown>
  if (!isValidUserId(id)) return null
  if (typeof name !== "string" || name.length > MAX_NAME_LENGTH) return null
  if (typeof email !== "string" || email.length > MAX_EMAIL_LENGTH) return null
  if (typeof verifiedAt !== "number" || !Number.isFinite(verifiedAt) || verifiedAt < 0) return null
  if (verifiedAt > now + FUTURE_SKEW_MS) return null
  return { id, name, email, verifiedAt }
}

/** 保存したユーザーを読む。形が合わなければ消して null を返す */
export function readLastKnownUser(now: number = Date.now()): LastKnownUser | null {
  const store = storage()
  if (!store) return null
  let raw: string | null
  try {
    raw = store.getItem(LAST_KNOWN_USER_KEY)
  } catch {
    return null
  }
  if (raw === null) return null
  let parsed: LastKnownUser | null = null
  try {
    parsed = parse(JSON.parse(raw), now)
  } catch {
    parsed = null
  }
  if (!parsed) clearLastKnownUser()
  return parsed
}

/**
 * そのユーザーが since（前に読んだ verifiedAt）より後に、ログイン中だと確かめ直されたか。
 * ほかのタブで入り直したことは、このタブのセッションには伝わらないので、後始末の途中はこれで確かめる（#354）
 */
export function isVerifiedAfter(userId: string, since: number): boolean {
  const known = readLastKnownUser()
  return known?.id === userId && known.verifiedAt > since
}

/** "offline" に使えるか（最後に確かめてから 30 日以内） */
export function isFreshForOffline(user: LastKnownUser, now: number = Date.now()): boolean {
  return now - user.verifiedAt <= OFFLINE_SESSION_MAX_AGE_MS
}

/** "offline" に使えるユーザー（形が合い、30 日以内）。なければ null */
export function readOfflineUser(now: number = Date.now()): LastKnownUser | null {
  const user = readLastKnownUser(now)
  return user && isFreshForOffline(user, now) ? user : null
}

/**
 * ログイン中だと確かめたユーザーを保存する（verifiedAt は今）。形が合わなければ保存せず false を返し、
 * 前の記録も消す（前の別のユーザーが "offline" で出ないように）
 */
export function saveLastKnownUser(
  user: { id: string; name: string; email: string },
  now: number = Date.now()
): boolean {
  const record = parse({ id: user.id, name: user.name, email: user.email, verifiedAt: now }, now)
  const store = storage()
  if (!store) return false
  if (!record) {
    clearLastKnownUser()
    return false
  }
  try {
    store.setItem(LAST_KNOWN_USER_KEY, JSON.stringify(record))
    return true
  } catch {
    return false
  }
}

/**
 * セッションが切れたと確かめたユーザーを、"offline" に使えないようにする（verifiedAt を 0 にする）。
 * ID・名前・メールは残す（未送信の変更の持ち主の突き合わせと、セッション切れの知らせに使う）。
 * 同じユーザーのログインを確かめたら、saveLastKnownUser で verifiedAt が今に戻る（#62 O9 の D2）
 */
export function markSessionEnded(userId: string): void {
  const store = storage()
  if (!store) return
  const user = readLastKnownUser()
  if (!user || user.id !== userId || user.verifiedAt === 0) return
  try {
    store.setItem(LAST_KNOWN_USER_KEY, JSON.stringify({ ...user, verifiedAt: 0 }))
  } catch {
    // 書けないときは消す（"offline" で出さないことを優先する）
    clearLastKnownUser(userId)
  }
}

/**
 * 保存したユーザーを消す。userId を渡したら、その ID のときだけ消す（壊れた値は消す）
 */
export function clearLastKnownUser(userId?: string): void {
  const store = storage()
  if (!store) return
  try {
    if (userId !== undefined) {
      const raw = store.getItem(LAST_KNOWN_USER_KEY)
      if (raw !== null) {
        let id: unknown
        try {
          id = (JSON.parse(raw) as { id?: unknown } | null)?.id
        } catch {
          id = undefined
        }
        if (isValidUserId(id) && id !== userId) return
      }
    }
    store.removeItem(LAST_KNOWN_USER_KEY)
  } catch {
    // 消せない（ストレージが使えない）ときは何もしない
  }
}
