import type { McpToolRefusal } from "./tool"

/** グループを選んだ道具が断るときの応答（#428 の design の D7） */

/** 許可がそろっていない・入っていない・ないグループ。どれかは区別しない */
export const GROUP_UNAVAILABLE = {
  ok: false,
  code: "group_unavailable",
  message: "このグループの商品は使えません。list_groups で、使えるグループを確かめてください。",
} as const satisfies McpToolRefusal

/** 使えるグループだが、本人が今の鍵をまだ受け取っていない。使えると確かめた後にだけ返す */
export const GROUP_KEY_WAITING = {
  ok: false,
  code: "group_key_waiting",
  message:
    "このグループの鍵を、まだ受け取っていません。買い物メモのアプリを開いてください。それでも使えなければ、グループのメンバーに鍵を渡してもらってください。",
} as const satisfies McpToolRefusal
