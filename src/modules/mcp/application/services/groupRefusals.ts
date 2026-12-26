import { GROUP_REASONS } from "../../domain/groupReasons"
import type { McpToolRefusal } from "./tool"

/** グループを選んだ道具が断るときの応答（#428 の design の D7） */

export const GROUP_ID_ERROR = "group_id は、list_groups が返した ID にしてください。"

/** 許可がそろっていない・入っていない・ないグループ。どれかは区別しない */
export const GROUP_UNAVAILABLE = {
  ok: false,
  code: GROUP_REASONS.unavailable,
  message: "このグループの商品は使えません。list_groups で、使えるグループを確かめてください。",
} as const satisfies McpToolRefusal

/** 使えるグループだが、本人が今の鍵をまだ受け取っていない。使えると確かめた後にだけ返す */
export const GROUP_KEY_WAITING = {
  ok: false,
  code: GROUP_REASONS.keyWaiting,
  message:
    "このグループの鍵を、まだ受け取っていません。買い物メモのアプリを開いてください。それでも使えなければ、グループのメンバーに鍵を渡してもらってください。",
} as const satisfies McpToolRefusal

/** 使えるグループだが、オーナーが削除を許していない */
const GROUP_DELETE_OFF = {
  ok: false,
  code: GROUP_REASONS.deleteOff,
  message:
    "このグループでは、商品の削除が許されていません。グループのオーナーが、買い物メモのグループの画面で許すと消せます。その後に、新しい request_id で呼んでください。",
} as const satisfies McpToolRefusal

/** 使えるグループだが、鍵の入れ替えを待っているか、書く前に鍵が替わった */
const GROUP_KEY_CHANGING = {
  ok: false,
  code: GROUP_REASONS.keyChanging,
  message:
    "このグループは暗号化の鍵を入れ替えているので、今は書けません（見ることはできます）。グループのメンバーが買い物メモのアプリを開くと、書けるようになります。その後に、新しい request_id で呼んでください。",
} as const satisfies McpToolRefusal

/**
 * 書く直前に使えなくなった。お知らせを残す段で断れば操作の記録は残らず、使えるようになった後に同じ request_id でも書ける。
 * その後の書く段で断ると、結果が記録に残り、同じ request_id では断られ続ける。どちらでも通るよう、新しい request_id を案内する
 */
const GROUP_UNAVAILABLE_ON_WRITE = {
  ...GROUP_UNAVAILABLE,
  message: `${GROUP_UNAVAILABLE.message}使えるようになったら、新しい request_id で呼んでください。`,
} as const satisfies McpToolRefusal

const REFUSALS = [GROUP_UNAVAILABLE_ON_WRITE, GROUP_DELETE_OFF, GROUP_KEY_CHANGING]

/** 操作を断った理由の符号から、グループの側の理由の応答を引く。ほかの理由なら undefined */
export function groupRefusalOf(reason: string | undefined): McpToolRefusal | undefined {
  return REFUSALS.find(({ code }) => code === reason)
}
