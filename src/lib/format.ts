/**
 * 画面での数量の表し方（#264）。数量は全角の乗算記号（U+00D7）で「×2」と出す。
 */
export function formatQuantity(quantity: number): string {
  return `×${quantity}`
}

/** 数量が 2 以上なら「<名前> ×<数量>」、1 なら名前だけを返す */
export function withQuantity(name: string, quantity: number): string {
  return quantity > 1 ? `${name} ${formatQuantity(quantity)}` : name
}
