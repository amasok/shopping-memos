/**
 * 個人の行で、端末が暗号化する列（#299。design.md の D3）。名前は SQL のテーブル名・列名で、値の AAD に入る。
 * 一度使った名前は変えない（変えると、前に暗号化した値が解けなくなる）
 */
export const E2EE_COLUMNS = {
  items: ["name", "memo"],
  tags: ["name"],
  shopping_lists: ["name", "location"],
  list_items: ["name", "memo"],
} as const

export type E2eeTable = keyof typeof E2EE_COLUMNS

/**
 * 解けない `e1.` の値の代わりに出す文字。暗号文の文字列は画面に出さない。
 * この文字の値は、ほかの行に写さず、保存も送信もしない
 */
export const UNREADABLE_TEXT = "（読めない値）"

/** 値の置き場所（テーブル・列・行の ID） */
export type E2eeCell = {
  [T in E2eeTable]: { table: T; column: (typeof E2EE_COLUMNS)[T][number]; rowId: string }
}[E2eeTable]
