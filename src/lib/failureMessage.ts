/**
 * 書き込みの失敗の知らせの文言を作る（#259）。
 * phrase は「保存できませんでした」のような失敗の句。エラーの中身は入れない。
 */
export function failureMessage(phrase: string, { online }: { online: boolean }): string {
  if (!online) {
    return `オフラインのため${phrase}。通信できるところでもう一度お試しください`
  }
  return `${phrase}。もう一度お試しください`
}

/** 端末がオフラインと分かるときだけ false。navigator が無いときはオンラインとみなす */
export function isOnline(): boolean {
  if (typeof navigator === "undefined") return true
  return navigator.onLine !== false
}
