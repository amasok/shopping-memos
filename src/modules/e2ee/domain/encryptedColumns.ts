import type { SyncPushEntity } from "@/shared/schemas/sync"

/**
 * 端末が暗号化する列（#299 の design.md の D3 と、#300 の D3）。名前は SQL のテーブル名・列名で、値の AAD に入る。
 * 一度使った名前は変えない（変えると、前に暗号化した値が解けなくなる）。
 * 同期のパッチ・merge の行もこの名前で引く（rejectEncryptedColumns）ので、同期の入力のキーとも同じにする
 */
export const E2EE_COLUMNS = {
  items: ["name", "memo"],
  tags: ["name"],
  shopping_lists: ["name", "location"],
  list_items: ["name", "memo"],
  groups: ["name"],
} as const

export type E2eeTable = keyof typeof E2EE_COLUMNS

/** 個人の行とグループの行の両方がある表（グループの名前は、グループの鍵だけで暗号化する） */
export type E2eeRowTable = Exclude<E2eeTable, "groups">

/** 同期の entity の、暗号化した値の置き場所のテーブル（SQL の名前） */
export const E2EE_TABLE_OF: Record<SyncPushEntity, E2eeRowTable> = {
  item: "items",
  tag: "tags",
  list: "shopping_lists",
  listItem: "list_items",
}

/** 暗号化する列の値を持つ行（一部の列だけの更新なら、ない列は undefined）。ほかの列が付いていてもよい */
export type E2eeColumnValues<T extends E2eeTable> = { readonly [C in (typeof E2EE_COLUMNS)[T][number]]?: unknown }

/** 行をロックする順（リスト → タグ → 商品 → リストの商品。sync.push・グループの削除と同じ） */
export const E2EE_ROW_TABLES = [
  "shopping_lists",
  "tags",
  "items",
  "list_items",
] as const satisfies readonly E2eeRowTable[]

/**
 * 解けない `e1.` の値の代わりに出す文字。暗号文の文字列は画面に出さない。
 * この文字の値は、ほかの行に写さず、保存も送信もしない
 */
export const UNREADABLE_TEXT = "（読めない値）"

/**
 * 値の置き場所（テーブル・列・行の ID）。
 * お知らせの details（#428）は、列の全体ではなく、JSON の中の一部の値だけを暗号化し、同期もしないので、E2EE_COLUMNS には入れない。
 * rowId は、行の ID ではなく、値ごとに作った ID
 */
export type E2eeCell =
  | {
      [T in E2eeTable]: { table: T; column: (typeof E2EE_COLUMNS)[T][number]; rowId: string }
    }[E2eeTable]
  | { table: "notifications"; column: "details"; rowId: string }

/** お知らせに入れる、エージェントが 1 回に消した商品の名前の置き場所（#428） */
export const deletedNamesCell = (id: string): E2eeCell => ({ table: "notifications", column: "details", rowId: id })
