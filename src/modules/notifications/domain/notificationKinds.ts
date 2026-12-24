/** お知らせの種類（#376 の design D1・D3）。純粋なデータだけを置く（画面からも使う） */

interface KindSpec {
  /** グループの ID を持つか。相手がまだ ID を知らない招待と断りには、持たせない */
  hasGroup: boolean
  /** 本人の対応が要るか。済んだかは、読むときに調べる */
  needsAction: boolean
}

const KIND_SPECS = {
  join_requested: { hasGroup: true, needsAction: true },
  rekey_requested: { hasGroup: true, needsAction: true },
  invite_received: { hasGroup: false, needsAction: true },
  join_approved: { hasGroup: true, needsAction: false },
  join_declined: { hasGroup: false, needsAction: false },
  group_ownership_received: { hasGroup: true, needsAction: false },
  group_removed: { hasGroup: true, needsAction: false },
  group_deleted: { hasGroup: true, needsAction: false },
  /** 鍵を持つ最後の人の退会で、グループのデータを読めなくなりうる */
  group_key_loss: { hasGroup: true, needsAction: true },
  passkey_added: { hasGroup: false, needsAction: false },
  passkey_removed: { hasGroup: false, needsAction: false },
  /** 暗号化の鍵を開けるパスキー */
  key_passkey_added: { hasGroup: false, needsAction: false },
  key_passkey_removed: { hasGroup: false, needsAction: false },
  recovery_replaced: { hasGroup: false, needsAction: false },
  /** 暗号化の鍵の作り直し */
  reset_requested: { hasGroup: false, needsAction: false },
  reset_cancelled: { hasGroup: false, needsAction: false },
  reset_executed: { hasGroup: false, needsAction: false },
  /** 退会 */
  deletion_requested: { hasGroup: false, needsAction: false },
  deletion_cancelled: { hasGroup: false, needsAction: false },
  deletion_postponed: { hasGroup: false, needsAction: false },
  /** 外部のエージェントのトークン（#304） */
  mcp_token_created: { hasGroup: false, needsAction: false },
  mcp_token_revoked: { hasGroup: false, needsAction: false },
} as const satisfies Record<string, KindSpec>

export type NotificationKind = keyof typeof KIND_SPECS

type KindWhere<Spec extends Partial<KindSpec>> = {
  [Kind in NotificationKind]: (typeof KIND_SPECS)[Kind] extends Spec ? Kind : never
}[NotificationKind]

export type GroupNotificationKind = KindWhere<{ hasGroup: true }>
export type ActionNotificationKind = KindWhere<{ needsAction: true }>

/** 書くお知らせ。グループの ID を持たない種類には、ID を渡せない */
export type Notice =
  | { kind: GroupNotificationKind; groupId: string }
  | { kind: Exclude<NotificationKind, GroupNotificationKind>; groupId?: undefined }

export const NOTIFICATION_KINDS = Object.keys(KIND_SPECS) as NotificationKind[]

export function needsAction(kind: NotificationKind): kind is ActionNotificationKind {
  return KIND_SPECS[kind].needsAction
}

/** 起きてから残す期間。見たかどうかによらない（ログイン履歴と同じ長さ） */
export const NOTIFICATION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
