import type { Env } from "./deployment"

/**
 * サーバーが実行のときに読む機能のスイッチ（#388）。使える値は .env.example、本番での使い方は docs/operations/
 *
 * - 要求のたびに読む（モジュールの読み込みのときに固定しない）
 * - 書き間違いで起動を止めない。知らない値は安全な側に倒し、起動時に名前だけを知らせる（値は出さない）
 */

function normalize(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? ""
}

/**
 * 個人のデータの暗号化を新しく始めてよいか（#299）。未設定（空）か on のときだけ始める。
 * 止めるためのスイッチなので、off の書き間違いや知らない値では止める
 */
export function canStartPersonalEncryption(env: Env = process.env): boolean {
  return ["", "on"].includes(normalize(env.E2EE_START_ENCRYPTION))
}

/**
 * グループの暗号化を新しく始めてよいか（#300）。一度始まると平文に戻せないので、on と完全に一致するときだけ始める
 * （ON や前後の空白は on とみなさず、起動時に知らせるだけにする）
 */
export function canStartGroupEncryption(env: Env = process.env): boolean {
  return env.E2EE_GROUP_ENCRYPTION === "on"
}

/**
 * 外部のエージェントの入口（/api/mcp）を開き、トークンを発行してよいか（#304）。on と完全に一致するときだけ開く
 * （グループの暗号化と同じく、書き間違いでは開けない）
 */
export function isMcpServerOn(env: Env = process.env): boolean {
  return env.MCP_SERVER === "on"
}

/** 強制更新の最低リリース番号（ビルド時刻のミリ秒）。未設定や数でない値は 0（強制しない） */
export function minClientRelease(env: Env = process.env): number {
  return Number(env.MIN_CLIENT_RELEASE ?? 0) || 0
}

/** 知らない値が入っているスイッチの名前。値は返さない */
export function findUnknownSwitches(env: Env = process.env): string[] {
  const names: string[] = []
  if (!["", "on", "off"].includes(normalize(env.E2EE_START_ENCRYPTION))) names.push("E2EE_START_ENCRYPTION")
  if (!canStartGroupEncryption(env) && !["", "off"].includes(normalize(env.E2EE_GROUP_ENCRYPTION))) {
    names.push("E2EE_GROUP_ENCRYPTION")
  }
  if (!isMcpServerOn(env) && !["", "off"].includes(normalize(env.MCP_SERVER))) names.push("MCP_SERVER")
  const release = Number(env.MIN_CLIENT_RELEASE ?? 0)
  if (!Number.isSafeInteger(release) || release < 0) names.push("MIN_CLIENT_RELEASE")
  return names
}

/** サーバーの起動時に、知らない値のスイッチを知らせる。起動は止めない */
export function warnUnknownSwitchesAtStartup(env: Env = process.env): void {
  const names = findUnknownSwitches(env)
  if (names.length > 0) console.warn(`[env] スイッチの値が正しくありません: ${names.join(", ")}`)
}
