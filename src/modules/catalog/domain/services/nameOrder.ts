/**
 * 名前の並び（#297 の design D5）
 *
 * UTF-16 のコード単位の順で比べる（端末の DB（IndexedDB）の並びと同じ。DB の照合順序は使わない）。
 * サーバーでは名前が暗号化されるので、復号してからこの関数で並べる
 */
export function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** 名前の順に並べた新しい配列を返す（元の配列は変えない。同じ名前は元の順を保つ） */
export function sortByName<T extends { name: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((x, y) => compareNames(x.name, y.name))
}
