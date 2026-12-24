/**
 * サーバーの起動時の処理（Next.js の instrumentation）
 *
 * 機能のスイッチの書き間違いを知らせ（#388。起動は止めない）、認証とメールの環境変数を確かめる（#61 A3a 0.3）。
 * Node.js のランタイムだけで行う
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return
  const { warnUnknownSwitchesAtStartup } = await import("@/infrastructure/env/switches")
  warnUnknownSwitchesAtStartup()
  const { assertAuthEnvAtStartup } = await import("@/infrastructure/auth/startup")
  assertAuthEnvAtStartup()
}
