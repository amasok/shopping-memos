/**
 * パスキーの機能を出すか（#61 A5 の D3）。サーバーは env.ts の resolveAuthEnv で同じ変数を実行時に読む。
 * NEXT_PUBLIC_ の値はビルド時に埋め込まれるので、process.env.NEXT_PUBLIC_PASSKEY_ENABLED をそのまま書く
 */
export function isPasskeyEnabled(value: string | undefined = process.env.NEXT_PUBLIC_PASSKEY_ENABLED): boolean {
  return value === "true"
}
