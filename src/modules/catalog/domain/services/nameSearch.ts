/**
 * 名前の部分一致（#297 の design D5）
 *
 * 大文字と小文字は区別する。`%`・`_` などは文字そのものとして扱う（SQL の LIKE のワイルドカードにしない）。
 * サーバーでは名前が暗号化されるので、復号してからこの関数で絞り込む
 */
export function nameMatches(name: string, searchText: string): boolean {
  return name.includes(searchText)
}
