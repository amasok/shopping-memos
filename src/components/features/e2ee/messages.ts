/**
 * 暗号化の画面の文言（#299。design-recovery.md の「文言の方針」）
 *
 * 用語は「暗号化の鍵」「復旧キー」にそろえ、PRF・E2EE という言葉は出さない。
 * 前からあるデータの暗号化は鍵を開いた後に進むので、終わる前に「もう全部暗号化されている」と読める文にしない
 */
export const E2EE_MESSAGES = {
  loss: "パスキーと復旧キーを両方なくすと、個人のデータは運営にも戻せません",
  startsAfterSetup: "準備が終わると、個人のデータの暗号化が始まります",
  migrating: "個人のデータを、鍵が開いている間に順に暗号化しています",
  migrated: "個人のデータは暗号化されています",
  started: "個人のデータの暗号化を始めます。前からあるデータも、アプリを開いている間に順に暗号化します",

  recoveryInvalid: "復旧キーが正しくありません",
  recoveryMismatch: "この復旧キーでは開けません。作り直したことがあれば、いちばん新しい復旧キーを入力してください",
  confirmMismatch: "復旧キーの最後の 4 文字が違います",
  setupLost: "先ほど表示した復旧キーは使われません。破棄してください",

  passkeyCannotOpen: "このパスキーでは開けません。復旧キーで開いてください",
  passkeyNotYet:
    "このパスキーでは、まだ鍵を開けません。復旧キーで開くと、次からこのパスキーでも開けるようになります",
  passkeyCancelled: "パスキーの確認を中止しました",
  passkeyUnsupported: "このパスキーは、暗号化の鍵を開くのには使えません（パスキーが対応していないため）",

  protectFailed: "パスキーで守るようにできませんでした。時間をおいて、もう一度お試しください",
  storedKeyMissing: "この端末の鍵を使えませんでした。復旧キーで開いてください",

  network: "通信できませんでした。通信の状態を確かめて、もう一度お試しください",
  rateLimited: "しばらく時間をおいてからお試しください",
  setupUncertain:
    "準備が終わったか確かめられませんでした。控えた復旧キーは捨てずに、通信の状態を確かめて、もう一度送ってください",
  recreateUncertain:
    "作り直しが終わったか確かめられませんでした。新しい復旧キーと今までの復旧キーを両方とも捨てずに、もう一度送ってください",
  deviceDataLeft:
    "個人のデータを消しましたが、この端末に残ったデータを消せませんでした。いちどログアウトしてください",
} as const

/** 端末の暗号化で守れる範囲（design-local.md の「守れる範囲」） */
export const DEVICE_PROTECTION = {
  prf: "最後に使ってから 24 時間が過ぎた後にアプリで開かれたときと、ログアウトした端末は守れます。端末のディスクを写し取られたときや、開発者向けの道具からは守れません",
  persistent: "この端末では、端末の中のデータは暗号化されません",
} as const

/** 守るもの */
export const PROTECTED = [
  "個人のリスト・商品・タグの名前とメモ、購入場所を、この端末で暗号化してから送ります。運営を含め、サーバーでは読めなくなります",
] as const

/** 守らないもの */
export const NOT_PROTECTED = [
  "グループのデータ（今後対応します）",
  "表示名・メールアドレス・数量や日時",
  "プレビューを表示した URL（プレビューのためにサーバーに送られます。記録はしません）",
  "鍵が開いている端末を、ほかの人にそのまま使われたとき",
  "端末の中のデータを直接写し取られたとき",
] as const

const pad = (n: number) => String(n).padStart(2, "0")

/** 2026年12月9日 10:05 の形 */
export function formatDateTime(value: Date | string): string {
  const d = new Date(value)
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
