import { resolveEmailConfig } from "./email/env"
import { resolveAuthEnv } from "./env"
import { resolveFieldKeyring } from "@/infrastructure/crypto/keyring"
import { resolveEmailLookupKey } from "@/infrastructure/crypto/emailLookup"

/**
 * サーバーの起動時に、認証とメールの環境変数を確かめる（#61 A3a 0.3）
 *
 * src/instrumentation.ts の register から呼ぶ。本番・Vercel で欠けていれば例外を投げ、起動を止める
 * （最初のログインまで気づかない、を避ける）。`next build` では呼ばれない
 */
export function assertAuthEnvAtStartup(env: Record<string, string | undefined> = process.env): void {
  resolveAuthEnv(env)
  resolveEmailConfig(env)
  // 列の暗号化の鍵（#297 の D2）。書き込みの暗号化が off でも確かめる
  resolveFieldKeyring(env)
  // メールの照合の鍵（#297 の D5b）
  resolveEmailLookupKey(env)
}
