import { createHash, timingSafeEqual } from "node:crypto"
import { E2EE_ERRORS, type E2eeErrorCode } from "@/shared/schemas/e2ee"
import type { KeySet } from "../../domain/repositories/KeySetRepository"

/** 鍵の操作を断る理由。message は符号だけで、値・鍵は含めない */
export class E2eeError extends Error {
  constructor(readonly code: E2eeErrorCode) {
    super(code)
    this.name = "E2eeError"
  }
}

export type ActiveKeySet = KeySet & { authKeyHash: string }
type Holder = { readonly keySet: KeySet | null }

/** 32 バイトのハッシュ（base64url）を定数時間で比べる */
export function isSameHash(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a, "base64url"), Buffer.from(b, "base64url")]
  return x.length === y.length && timingSafeEqual(x, y)
}

/** 示された 32 バイトの値（authKey・本人の値・通行の値）の SHA-256 が、置いてあるハッシュと同じか */
export function matchesHash(secret: string, storedHash: string): boolean {
  return isSameHash(createHash("sha256").update(Buffer.from(secret, "base64url")).digest("base64url"), storedHash)
}

export function requireKeys({ keySet }: Holder): ActiveKeySet {
  if (!keySet || keySet.authKeyHash === null) throw new E2eeError(E2EE_ERRORS.noKeys)
  return { ...keySet, authKeyHash: keySet.authKeyHash }
}

/** 鍵を持つことの証し（authKey）を、ロックの中で確かめる */
export function requireAuthKey(locked: Holder, authKey: string): ActiveKeySet {
  const keySet = requireKeys(locked)
  if (!matchesHash(authKey, keySet.authKeyHash)) throw new E2eeError(E2EE_ERRORS.authKeyInvalid)
  return keySet
}

/** 暗号化を始めた利用者か（移行の操作の前提） */
export function requireStarted(holder: Holder): ActiveKeySet {
  const keySet = requireKeys(holder)
  if (!keySet.encryptionStartedAt) throw new E2eeError(E2EE_ERRORS.notStarted)
  return keySet
}
