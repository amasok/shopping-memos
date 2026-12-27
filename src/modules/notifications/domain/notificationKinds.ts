import type { AgentAction } from "./agentActivity"

/** お知らせの種類（#376 の design D1・D3）。純粋なデータだけを置く（画面からも使う） */

/**
 * プッシュで送る区分。端末は、これだけで通知の文を決める（src/lib/sw/pushMessages.ts）。
 * safety は本人のアカウントのこと。ほかの人の出来事で止まらないよう、送る量をほかの区分と別に数える。
 * agent は、外部のエージェントが本人かグループのデータに書いたこと
 */
export type PushCategory = "join_request" | "rekey_request" | "invite" | "group" | "safety" | "agent"

interface KindSpec {
  /** グループの ID を持つか。相手がまだ ID を知らない招待と断りには、持たせない */
  hasGroup: boolean
  /** 本人の対応が要るか。済んだかは、読むときに調べる */
  needsAction: boolean
  push: PushCategory
  /** 外部のエージェントの操作で、件数を持つか */
  hasCount?: true
}

const KIND_SPECS = {
  join_requested: { hasGroup: true, needsAction: true, push: "join_request" },
  rekey_requested: { hasGroup: true, needsAction: true, push: "rekey_request" },
  invite_received: { hasGroup: false, needsAction: true, push: "invite" },
  join_approved: { hasGroup: true, needsAction: false, push: "group" },
  join_declined: { hasGroup: false, needsAction: false, push: "group" },
  group_ownership_received: { hasGroup: true, needsAction: false, push: "group" },
  group_removed: { hasGroup: true, needsAction: false, push: "group" },
  group_deleted: { hasGroup: true, needsAction: false, push: "group" },
  /** 鍵を持つ最後の人の退会で、グループのデータを読めなくなりうる */
  group_key_loss: { hasGroup: true, needsAction: true, push: "group" },
  /** グループの商品を外部のエージェントに使わせる設定（#428）。requested は、まだ許可していない人への求め */
  group_agents_requested: { hasGroup: true, needsAction: true, push: "group" },
  group_agents_enabled: { hasGroup: true, needsAction: false, push: "group" },
  group_agents_delete_enabled: { hasGroup: true, needsAction: false, push: "group" },
  group_agents_disabled: { hasGroup: true, needsAction: false, push: "group" },
  passkey_added: { hasGroup: false, needsAction: false, push: "safety" },
  passkey_removed: { hasGroup: false, needsAction: false, push: "safety" },
  /** 暗号化の鍵を開けるパスキー */
  key_passkey_added: { hasGroup: false, needsAction: false, push: "safety" },
  key_passkey_removed: { hasGroup: false, needsAction: false, push: "safety" },
  recovery_replaced: { hasGroup: false, needsAction: false, push: "safety" },
  /** 暗号化の鍵の作り直し */
  reset_requested: { hasGroup: false, needsAction: false, push: "safety" },
  reset_cancelled: { hasGroup: false, needsAction: false, push: "safety" },
  reset_executed: { hasGroup: false, needsAction: false, push: "safety" },
  /** 退会 */
  deletion_requested: { hasGroup: false, needsAction: false, push: "safety" },
  deletion_cancelled: { hasGroup: false, needsAction: false, push: "safety" },
  deletion_postponed: { hasGroup: false, needsAction: false, push: "safety" },
  /** ログイン用のメールアドレスが変わった（#462） */
  email_changed: { hasGroup: false, needsAction: false, push: "safety" },
  /** 外部のエージェントのトークン（#304） */
  mcp_token_created: { hasGroup: false, needsAction: false, push: "safety" },
  mcp_token_revoked: { hasGroup: false, needsAction: false, push: "safety" },
  /** 外部のエージェントの操作（#433） */
  mcp_items_added: { hasGroup: false, needsAction: false, push: "agent", hasCount: true },
  mcp_items_updated: { hasGroup: false, needsAction: false, push: "agent", hasCount: true },
  mcp_list_created: { hasGroup: false, needsAction: false, push: "agent", hasCount: true },
  /** 元に戻せないので、追加などの通知に置き換えられないよう、区分を分ける */
  mcp_items_deleted: { hasGroup: false, needsAction: false, push: "safety", hasCount: true },
  /**
   * グループの商品への、だれかのエージェントの操作（#428）。今のメンバーの全員に届く。
   * 削除も agent にする。ほかの人のエージェントの削除で、端末の本物の安全の通知を置き換えないため
   */
  group_agent_items_added: { hasGroup: true, needsAction: false, push: "agent", hasCount: true },
  group_agent_items_updated: { hasGroup: true, needsAction: false, push: "agent", hasCount: true },
  group_agent_items_deleted: { hasGroup: true, needsAction: false, push: "agent", hasCount: true },
} as const satisfies Record<string, KindSpec>

export type NotificationKind = keyof typeof KIND_SPECS

type KindWhere<Spec extends Partial<KindSpec>> = {
  [Kind in NotificationKind]: (typeof KIND_SPECS)[Kind] extends Spec ? Kind : never
}[NotificationKind]

/** グループの商品への、だれかのエージェントの操作 */
export type GroupAgentNotificationKind = KindWhere<{ hasGroup: true; hasCount: true }>
export type GroupNotificationKind = Exclude<KindWhere<{ hasGroup: true }>, GroupAgentNotificationKind>
export type ActionNotificationKind = KindWhere<{ needsAction: true }>
/** 本人のエージェントの、本人だけに知らせる操作 */
export type CountedNotificationKind = KindWhere<{ hasGroup: false; hasCount: true }>

/** 外部のエージェントの操作のお知らせ。件数は、まだ見ていない同じ種類の行に足される */
export interface CountedNotice {
  kind: CountedNotificationKind
  itemCount: number
  groupId?: undefined
}

/** グループの商品への操作のお知らせ。件数は、行の合計と、by の人の分の両方に足される */
export interface GroupAgentNotice {
  kind: GroupAgentNotificationKind
  groupId: string
  by: AgentAction
  itemCount?: undefined
}

/** 書くお知らせ。グループの ID や件数を持たない種類には、渡せない */
export type Notice =
  | { kind: GroupNotificationKind; groupId: string; itemCount?: undefined }
  | CountedNotice
  | GroupAgentNotice
  | {
      kind: Exclude<NotificationKind, GroupNotificationKind | CountedNotificationKind | GroupAgentNotificationKind>
      groupId?: undefined
      itemCount?: undefined
    }

export const NOTIFICATION_KINDS = Object.keys(KIND_SPECS) as NotificationKind[]

export function needsAction(kind: NotificationKind): kind is ActionNotificationKind {
  return KIND_SPECS[kind].needsAction
}

export function pushCategoryOf(kind: NotificationKind): PushCategory {
  return KIND_SPECS[kind].push
}

/** 起きてから残す期間。見たかどうかによらない（ログイン履歴と同じ長さ） */
export const NOTIFICATION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
