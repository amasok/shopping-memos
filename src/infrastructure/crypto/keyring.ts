import { decodeBase64Key, hasDummyMarker, isDeployed, isVercelDeployment, type Env } from "@/infrastructure/env/deployment"

/**
 * 列の暗号化の鍵（#297 の design D2）
 *
 * - `FIELD_ENCRYPTION_KEYS`: `<版>:<base64 の 32 バイト>` をカンマで並べたもの（例: `1:...,2:...`）
 * - `FIELD_ENCRYPTION_ACTIVE_KEY`: 書くときに使う版
 *
 * 本番・Vercel（VERCEL_ENV が development 以外）か NODE_ENV=production では鍵が必須。ローカルの開発で
 * 2 つとも空なら、開発用の鍵を使う。Vercel の production・preview では、テスト用・CI 用・開発用の鍵を断る
 * （Preview の DB は本番から作った Neon のブランチのことがあるため）。
 *
 * 書き込みはいつも暗号化する（段階 4。移行の間の切り替え `FIELD_ENCRYPTION_WRITE` は消した。残っていても見ない）。
 * エラーの文言には環境変数の名前だけを書き、値は書かない
 */

export class FieldEncryptionConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FieldEncryptionConfigError"
  }
}

export interface FieldKeyring {
  /** 書くときに使う版 */
  activeVersion: number
  /** 版 → 32 バイトの鍵 */
  keys: ReadonlyMap<number, Buffer>
}

const VERSION_PATTERN = /^[1-9][0-9]{0,8}$/

/** 開発用の鍵（"dev-only-field-key-v1-0000000000" の base64）。ローカルの開発で鍵が空のときだけ使う */
export const DEV_FIELD_ENCRYPTION_KEYS = "1:ZGV2LW9ubHktZmllbGQta2V5LXYxLTAwMDAwMDAwMDA="

function blank(value: string | undefined): string | undefined {
  const v = value?.trim()
  return v ? v : undefined
}

function parseVersion(raw: string, name: string): number {
  if (!VERSION_PATTERN.test(raw)) {
    throw new FieldEncryptionConfigError(`列の暗号化の鍵の版が正しくありません: ${name}`)
  }
  return Number(raw)
}

function parseKeys(raw: string): Map<number, Buffer> {
  const keys = new Map<number, Buffer>()
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim()
    const sep = trimmed.indexOf(":")
    if (sep <= 0) {
      throw new FieldEncryptionConfigError("列の暗号化の鍵の形が正しくありません: FIELD_ENCRYPTION_KEYS")
    }
    const version = parseVersion(trimmed.slice(0, sep), "FIELD_ENCRYPTION_KEYS")
    const key = decodeBase64Key(trimmed.slice(sep + 1))
    if (!key) {
      throw new FieldEncryptionConfigError("列の暗号化の鍵は base64 の 32 バイトにしてください: FIELD_ENCRYPTION_KEYS")
    }
    if (keys.has(version)) {
      throw new FieldEncryptionConfigError("列の暗号化の鍵に同じ版が 2 回あります: FIELD_ENCRYPTION_KEYS")
    }
    keys.set(version, key)
  }
  return keys
}

/** 環境変数から鍵を読み、確かめる。誤りがあれば FieldEncryptionConfigError */
export function resolveFieldKeyring(env: Env): FieldKeyring {
  let rawKeys = blank(env.FIELD_ENCRYPTION_KEYS)
  let rawActive = blank(env.FIELD_ENCRYPTION_ACTIVE_KEY)

  if (rawKeys === undefined && rawActive === undefined && !isDeployed(env)) {
    rawKeys = DEV_FIELD_ENCRYPTION_KEYS
    rawActive = "1"
  }
  const missing = [
    rawKeys === undefined ? "FIELD_ENCRYPTION_KEYS" : null,
    rawActive === undefined ? "FIELD_ENCRYPTION_ACTIVE_KEY" : null,
  ].filter((name): name is string => name !== null)
  if (missing.length > 0) {
    throw new FieldEncryptionConfigError(`列の暗号化には次の環境変数が必要です: ${missing.join(", ")}`)
  }

  const keys = parseKeys(rawKeys as string)
  const activeVersion = parseVersion(rawActive as string, "FIELD_ENCRYPTION_ACTIVE_KEY")
  if (!keys.has(activeVersion)) {
    throw new FieldEncryptionConfigError(
      "有効な版の鍵が FIELD_ENCRYPTION_KEYS にありません: FIELD_ENCRYPTION_ACTIVE_KEY"
    )
  }

  if (isVercelDeployment(env) && [...keys.values()].some(hasDummyMarker)) {
    throw new FieldEncryptionConfigError("Vercel ではテスト用・開発用の鍵を使えません: FIELD_ENCRYPTION_KEYS")
  }

  return { activeVersion, keys }
}

let cache: { signature: string; keyring: FieldKeyring } | null = null

/**
 * 今の process.env の鍵（値が変わらない間は確かめ直さない）。
 * テストで環境変数を書き換えたときは、次の呼び出しで読み直す
 */
export function currentFieldKeyring(env: Env = process.env): FieldKeyring {
  const signature = [
    env.FIELD_ENCRYPTION_KEYS,
    env.FIELD_ENCRYPTION_ACTIVE_KEY,
    env.VERCEL_ENV,
    env.NODE_ENV,
  ].join("\u0000")
  if (cache?.signature === signature) return cache.keyring
  const keyring = resolveFieldKeyring(env)
  cache = { signature, keyring }
  return keyring
}
