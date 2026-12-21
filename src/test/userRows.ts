import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"

/**
 * テストで users に入れる行に、email の HMAC（users.email_hash。NOT NULL。#297 段階 4）を足す。
 * emailHash を指定した行はそのまま。正規化できないアドレスは、ほかと重ならない値にする
 */
type UserRowInput = { email: string; emailHash?: string | null }
type WithHash<T> = Omit<T, "emailHash"> & { emailHash: string }

function addHash<T extends UserRowInput>(row: T): WithHash<T> {
  const emailHash = row.emailHash ?? emailLookupHash(row.email) ?? `test-unnormalizable-${crypto.randomUUID()}`
  return { ...row, emailHash }
}

export function withEmailHash<T extends UserRowInput>(rows: T[]): WithHash<T>[]
export function withEmailHash<T extends UserRowInput>(row: T): WithHash<T>
export function withEmailHash<T extends UserRowInput>(rows: T | T[]): WithHash<T> | WithHash<T>[] {
  return Array.isArray(rows) ? rows.map(addHash) : addHash(rows)
}
