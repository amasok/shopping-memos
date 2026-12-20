/**
 * 列の暗号化の鍵（#297 の design D2）
 *
 * - `FIELD_ENCRYPTION_KEYS`: `<版>:<base64 の 32 バイト>` をカンマで並べたもの（例: `1:...,2:...`）
 * - `FIELD_ENCRYPTION_ACTIVE_KEY`: 書くときに使う版
 * - `FIELD_ENCRYPTION_WRITE`: `on` のときだけ暗号化して書く（D4。空・`off` なら平文で書く）
 *
 * 本番・Vercel（VERCEL_ENV が development 以外）か NODE_ENV=production では鍵が必須。ローカルの開発で
 * 2 つとも空なら、開発用の鍵を使う。Vercel の production・preview では、テスト用・CI 用・開発用の鍵を断る
 * （Preview の DB は本番から作った Neon のブランチのことがあるため）。
 *
 * 書き込みの切り替えが off でも鍵を確かめる（on にした時に初めて誤りに気づかないように）。
 * エラーの文言には環境変数の名前だけを書き、値は書かない
 */

type Env = Record<string, string | undefined>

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
  /** FIELD_ENCRYPTION_WRITE=on か */
  writeEnabled: boolean
}

const KEY_BYTES = 32
const VERSION_PATTERN = /^[1-9][0-9]{0,8}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/** 開発用の鍵（"dev-only-field-key-v1-0000000000" の base64）。ローカルの開発で鍵が空のときだけ使う */
export const DEV_FIELD_ENCRYPTION_KEYS = "1:ZGV2LW9ubHktZmllbGQta2V5LXYxLTAwMDAwMDAwMDA="

/**
 * テスト・CI・開発用の鍵の印。鍵のバイト列（ASCII として読む）にこれを含めておき、Vercel で使われたら断る
 */
const DUMMY_KEY_MARKERS = /not-for-production|dev-only|e2e-ci-only|e2e-local|test-only/i

function isDeployed(env: Env): boolean {
  return Boolean(env.VERCEL_ENV && env.VERCEL_ENV !== "development") || env.NODE_ENV === "production"
}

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
    const encoded = trimmed.slice(sep + 1)
    const key = BASE64_PATTERN.test(encoded) ? Buffer.from(encoded, "base64") : null
    if (!key || key.length !== KEY_BYTES || key.toString("base64") !== encoded) {
      throw new FieldEncryptionConfigError("列の暗号化の鍵は base64 の 32 バイトにしてください: FIELD_ENCRYPTION_KEYS")
    }
    if (keys.has(version)) {
      throw new FieldEncryptionConfigError("列の暗号化の鍵に同じ版が 2 回あります: FIELD_ENCRYPTION_KEYS")
    }
    keys.set(version, key)
  }
  return keys
}

function parseWrite(raw: string | undefined): boolean {
  const v = blank(raw)
  if (v === undefined || v === "off") return false
  if (v === "on") return true
  throw new FieldEncryptionConfigError("書き込みの暗号化の切り替えは on か off にしてください: FIELD_ENCRYPTION_WRITE")
}

/** 環境変数から鍵を読み、確かめる。誤りがあれば FieldEncryptionConfigError */
export function resolveFieldKeyring(env: Env): FieldKeyring {
  const writeEnabled = parseWrite(env.FIELD_ENCRYPTION_WRITE)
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

  if (env.VERCEL_ENV === "production" || env.VERCEL_ENV === "preview") {
    const dummy = [...keys.values()].some((key) => DUMMY_KEY_MARKERS.test(key.toString("latin1")))
    if (dummy) {
      throw new FieldEncryptionConfigError("Vercel ではテスト用・開発用の鍵を使えません: FIELD_ENCRYPTION_KEYS")
    }
  }

  return { activeVersion, keys, writeEnabled }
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
    env.FIELD_ENCRYPTION_WRITE,
    env.VERCEL_ENV,
    env.NODE_ENV,
  ].join("\u0000")
  if (cache?.signature === signature) return cache.keyring
  const keyring = resolveFieldKeyring(env)
  cache = { signature, keyring }
  return keyring
}
