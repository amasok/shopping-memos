import {
  pgTable,
  text,
  integer,
  boolean,
  bigint,
  check,
  timestamp,
  jsonb,
  primaryKey,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"
import { encryptedText } from "./encryptedText"

/**
 * 同期用の列（#62 O3。docs/features/offline-support.md「## 実装方針」）
 * - updatedAt: サーバーの書き込み時刻。pull のカーソル専用（LWW の判定には使わない）
 * - fieldModifiedAt: フィールド名 → 最後に適用した操作時刻（補正済みの ISO 文字列）。LWW の判定専用
 * - deletedAt: 論理削除（tombstone）の時刻
 */
const syncColumns = () => ({
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  fieldModifiedAt: jsonb("field_modified_at")
    .$type<Record<string, string>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  deletedAt: timestamp("deleted_at"),
})

// ============================================================
// Identity コンテキスト
// ============================================================

/**
 * ユーザー
 * NextAuthから同期
 */
export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    name: encryptedText("users", "name"),
    // 暗号文（#297 の D5b）。暗号文は毎回違うので一意の制約は持たない（段階 4 の contract で外した）。一意性は emailHash で守る
    email: encryptedText("users", "email").notNull(),
    // 正規化したアドレスの HMAC-SHA256（EMAIL_LOOKUP_KEY。src/infrastructure/crypto/emailLookup.ts）。
    // メールでユーザーを探すときはこの列で引く
    emailHash: text("email_hash").notNull(),
    // Auth.js 用（timestamp）。contract（#61 A6）で削除する
    emailVerified: timestamp("email_verified"),
    // Better Auth 用（boolean。#61 A2 の expand で追加し、email_verified から写した）
    emailVerifiedFlag: boolean("email_verified_flag").default(false).notNull(),
    image: text("image"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    // 最後に使った日時（ログインと sync.pull。1 日に 1 回まで）。移行しない利用者のデータを期限で消すときの起点（#299 の段階 6）
    lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("users_email_hash_idx").on(table.emailHash)]
)

/**
 * アカウント（OAuth連携）
 * Auth.js 用（#61 A3a で使わなくなった。Auth.js のデプロイに戻せるよう A6 の contract まで残す）
 */
export const accounts = pgTable(
  "accounts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    refresh_token: text("refresh_token"),
    access_token: text("access_token"),
    expires_at: integer("expires_at"),
    token_type: text("token_type"),
    scope: text("scope"),
    id_token: text("id_token"),
    session_state: text("session_state"),
  },
  (table) => [primaryKey({ columns: [table.provider, table.providerAccountId] })]
)

/**
 * セッション
 * NextAuth用
 */
export const sessions = pgTable("sessions", {
  sessionToken: text("session_token").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expires: timestamp("expires").notNull(),
})

/**
 * 検証トークン
 * NextAuth用（メール認証など）
 */
export const verificationTokens = pgTable(
  "verification_tokens",
  {
    identifier: text("identifier").notNull(),
    token: text("token").notNull(),
    expires: timestamp("expires").notNull(),
  },
  (table) => [primaryKey({ columns: [table.identifier, table.token] })]
)

// ------------------------------------------------------------
// Better Auth（#61。docs/features/passkey-email-auth.md の「### DB スキーマ」）
// A2 の expand で追加。移行の間は Auth.js のテーブル（accounts / sessions / verification_tokens）と
// 共存させるため、別の名前にする。key は Better Auth のフィールド名に合わせる（drizzleAdapter が key で引く）
// ------------------------------------------------------------

/**
 * Better Auth のセッション（データベースセッション）。
 * IP と User-Agent は暗号文（#306）。移行の間は平文の行も読む（読めないと、そのセッションの要求が全部失敗するため）
 */
export const authSessions = pgTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    ipAddress: encryptedText("auth_sessions", "ip_address", { acceptPlaintext: true }),
    userAgent: encryptedText("auth_sessions", "user_agent", { acceptPlaintext: true }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (table) => [index("auth_sessions_user_idx").on(table.userId)]
)

/** Better Auth のアカウント（ログイン方法ごとの行） */
export const authAccounts = pgTable(
  "auth_accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [index("auth_accounts_user_idx").on(table.userId)]
)

/**
 * Better Auth の検証（メールの OTP とパスキーのチャレンジ）
 * - identifier: 元の識別子（メールアドレスを含む）の HMAC（#306。crypto/keyedHash.ts）
 * - value: 暗号文。中身は OTP のハッシュか、パスキーの登録の JSON（メールアドレスを含む）
 */
export const authVerifications = pgTable(
  "auth_verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: encryptedText("auth_verifications", "value", { acceptPlaintext: true }).notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [index("auth_verifications_identifier_idx").on(table.identifier)]
)

/** パスキー（@better-auth/passkey。A5 で使う） */
export const passkeys = pgTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    name: encryptedText("passkeys", "name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull().unique(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    aaguid: text("aaguid"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("passkeys_user_idx").on(table.userId)]
)

/**
 * Better Auth のレート制限（storage: "database"。サーバーレスでメモリを共有できないため）。
 * key は「IP とパス」の HMAC（#306。encryptingAdapter が置き換える）
 */
export const rateLimits = pgTable("rate_limits", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
})

/**
 * OTP の送信・照合・制限の記録（#72。設計書「#### OTP 送信の乱用対策」、61-a3 の design の D4）
 * - email_hash: OTP_EVENT_HMAC_KEY を鍵にした HMAC-SHA256。管理者への知らせ（alerted）だけは特定のアドレスに結びつかないので NULL
 * - ip: 暗号文（#306。不正ログインの調査で見るためだけに持つ）。IP が取れないときは固定の値 'unknown' を暗号化する
 * - ip_hash: ip の HMAC（crypto/keyedHash.ts）。回数の計算・照合はこの列で行う。
 *   NULL は、切り替えの前のコードが書いた行だけ（ip は平文）。#306 の段階 4 で NOT NULL にする
 * - kind: sent（送信）/ attempted（照合の前に記録）/ locked / unlocked / notified（本人への制限の通知）/ alerted（管理者への知らせ）
 * 判定には直近 24 時間、保持は 30 日
 */
export const otpEvents = pgTable(
  "otp_events",
  {
    id: text("id").primaryKey(),
    emailHash: text("email_hash"),
    ip: encryptedText("otp_events", "ip", { acceptPlaintext: true }).notNull(),
    ipHash: text("ip_hash"),
    kind: text("kind").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("otp_events_email_kind_created_idx").on(table.emailHash, table.kind, table.createdAt),
    // 切り替えの前の平文の行を引くためのもの。暗号文には効かない（消すのは #306 の後の別の Issue）
    index("otp_events_email_ip_kind_created_idx").on(
      table.emailHash,
      table.ip,
      table.kind,
      table.createdAt
    ),
    index("otp_events_email_ip_hash_kind_created_idx").on(
      table.emailHash,
      table.ipHash,
      table.kind,
      table.createdAt
    ),
    // 全体の送信数の監視と、古い行の削除に使う
    index("otp_events_kind_created_idx").on(table.kind, table.createdAt),
    check(
      "otp_events_kind_check",
      // passkey_registered・passkey_notified は #61 A5（パスキーの登録の回数・通知の送信数の監視）
      sql`${table.kind} in ('sent', 'attempted', 'locked', 'unlocked', 'notified', 'alerted', 'passkey_registered', 'passkey_notified')`
    ),
    check("otp_events_email_hash_check", sql`${table.kind} = 'alerted' or ${table.emailHash} is not null`),
  ]
)

/**
 * ログイン履歴（#306 の D5）。ログインに成功してセッションを作るたびに 1 件。不正ログインの調査で見るためだけに持つ
 * - ip・user_agent: 暗号文。IP が取れなければ 'unknown'、User-Agent がなければ空文字を暗号化する
 * 保持は 90 日（loginHistoryPolicy.ts）
 */
export const loginEvents = pgTable(
  "login_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    method: text("method").notNull(),
    ip: encryptedText("login_events", "ip").notNull(),
    userAgent: encryptedText("login_events", "user_agent").notNull(),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    index("login_events_user_created_idx").on(table.userId, table.createdAt),
    // 期限の掃除に使う
    index("login_events_created_idx").on(table.createdAt),
    check("login_events_method_check", sql`${table.method} in ('email-otp', 'passkey', 'other')`),
  ]
)

/**
 * 運営者が認証の記録を復号して見た記録（#306 の D7）
 * - reason: 見た理由。ip: 要求元。どちらも暗号文
 * 保持は 365 日（loginHistoryPolicy.ts）
 */
export const authRecordViews = pgTable(
  "auth_record_views",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    reason: encryptedText("auth_record_views", "reason").notNull(),
    ip: encryptedText("auth_record_views", "ip").notNull(),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    index("auth_record_views_user_created_idx").on(table.userId, table.createdAt),
    // 全利用者の直近の閲覧の件数と、期限の掃除に使う
    index("auth_record_views_created_idx").on(table.createdAt),
  ]
)

/**
 * グループ
 * 共有単位
 */
export const groups = pgTable(
  "groups",
  {
    id: text("id").primaryKey(),
    name: encryptedText("groups", "name").notNull(),
    inviteCode: text("invite_code").notNull().unique(), // 8文字の招待コード（旧形式は6文字）
    inviteEnabled: boolean("invite_enabled").default(true).notNull(),
    // 招待コードの有効期限。アプリは発行時に明示的に設定する。
    // DB の既定値は、既存行と旧バージョンのアプリが作るグループ用（後方互換）
    inviteCodeExpiresAt: timestamp("invite_code_expires_at")
      .default(sql`now() + interval '7 days'`)
      .notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("groups_invite_code_idx").on(table.inviteCode)]
)

/**
 * グループメンバー
 * 役割: owner（管理者）、member（一般）
 */
export const groupMembers = pgTable(
  "group_members",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"), // 'owner' | 'member'
    joinedAt: timestamp("joined_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("group_members_group_user_idx").on(table.groupId, table.userId)]
)

/**
 * 招待リンク
 * 7日有効、1回限り使用可能
 */
export const inviteLinks = pgTable(
  "invite_links",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: timestamp("expires_at").notNull(),
    usedAt: timestamp("used_at"),
    usedBy: text("used_by").references(() => users.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("invite_links_group_idx").on(table.groupId)]
)

/**
 * 招待コードによる参加の試行履歴
 * ユーザーごとの試行回数制限（総当たり対策）に使う
 */
export const inviteCodeAttempts = pgTable(
  "invite_code_attempts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    attemptedAt: timestamp("attempted_at").defaultNow().notNull(),
  },
  (table) => [
    index("invite_code_attempts_user_attempted_idx").on(table.userId, table.attemptedAt),
  ]
)

// ============================================================
// Catalog コンテキスト
// ============================================================

/**
 * アイテム（買いたいもの）
 * userId: 作成者（必須）
 * groupId: グループ（オプション、nullなら個人アイテム）
 */
export const items = pgTable(
  "items",
  {
    id: text("id").primaryKey(),
    name: encryptedText("items", "name").notNull(),
    quantity: integer("quantity").notNull().default(1),
    memo: encryptedText("items", "memo"),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    groupId: text("group_id").references(() => groups.id, { onDelete: "set null" }),
    purchasedAt: timestamp("purchased_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    ...syncColumns(),
  },
  (table) => [
    index("items_user_idx").on(table.userId),
    index("items_group_idx").on(table.groupId),
    index("items_purchased_idx").on(table.purchasedAt),
    index("items_group_updated_idx").on(table.groupId, table.updatedAt),
    index("items_user_updated_idx").on(table.userId, table.updatedAt),
  ]
)

/**
 * タグ
 * アイテムの分類用
 * userId: 作成者（必須）
 * groupId: グループ（オプション、nullなら個人タグ）
 */
export const tags = pgTable(
  "tags",
  {
    id: text("id").primaryKey(),
    name: encryptedText("tags", "name").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    groupId: text("group_id").references(() => groups.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    ...syncColumns(),
  },
  (table) => [
    index("tags_user_idx").on(table.userId),
    index("tags_group_idx").on(table.groupId),
    index("tags_group_updated_idx").on(table.groupId, table.updatedAt),
    index("tags_user_updated_idx").on(table.userId, table.updatedAt),
  ]
)

/**
 * アイテムとタグの中間テーブル
 */
export const itemTags = pgTable(
  "item_tags",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    tagId: text("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.itemId, table.tagId] })]
)

// ============================================================
// Shopping コンテキスト
// ============================================================

/**
 * 買い物リスト
 * ステータス: in_progress（進行中）、completed（完了）
 * userId: 作成者（必須）
 * groupId: グループ（オプション、nullなら個人リスト）
 * purchasedAt: 購入日時（入っていれば購入履歴として表示）
 */
export const shoppingLists = pgTable(
  "shopping_lists",
  {
    id: text("id").primaryKey(),
    name: encryptedText("shopping_lists", "name").notNull(),
    status: text("status").notNull().default("in_progress"), // 'in_progress' | 'completed'
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    groupId: text("group_id").references(() => groups.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    completedAt: timestamp("completed_at"),
    purchasedAt: timestamp("purchased_at"), // 購入日時（購入履歴として表示）
    location: encryptedText("shopping_lists", "location"), // 購入場所
    ...syncColumns(),
  },
  (table) => [
    index("shopping_lists_user_idx").on(table.userId),
    index("shopping_lists_group_idx").on(table.groupId),
    index("shopping_lists_status_idx").on(table.status),
    index("shopping_lists_purchased_idx").on(table.purchasedAt),
    index("shopping_lists_group_updated_idx").on(table.groupId, table.updatedAt),
    index("shopping_lists_user_updated_idx").on(table.userId, table.updatedAt),
  ]
)

/**
 * リスト内アイテム
 * Catalog.Itemのスナップショット
 * userId: 作成者（必須）
 */
export const listItems = pgTable(
  "list_items",
  {
    id: text("id").primaryKey(),
    listId: text("list_id")
      .notNull()
      .references(() => shoppingLists.id, { onDelete: "cascade" }),
    name: encryptedText("list_items", "name").notNull(),
    quantity: integer("quantity").notNull().default(1),
    memo: encryptedText("list_items", "memo"),
    tagIds: text("tag_ids").array(), // スナップショット（正規化しない）
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    groupId: text("group_id"),
    checked: boolean("checked").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    ...syncColumns(),
  },
  (table) => [
    index("list_items_list_idx").on(table.listId),
    index("list_items_user_idx").on(table.userId),
    index("list_items_group_updated_idx").on(table.groupId, table.updatedAt),
    index("list_items_user_updated_idx").on(table.userId, table.updatedAt),
  ]
)

// purchase_history テーブルは廃止
// 購入履歴は shopping_lists.purchased_at が入っているレコードとして表示

// ============================================================
// E2EE コンテキスト（#299）
// ============================================================

/**
 * 利用者の個人の鍵の組。利用者ごとに 1 行。鍵そのものは置かない（端末が作った包みは e2ee_key_wraps）。
 * 利用者の状態（鍵なし・鍵あり・暗号化中・移行済み）は、この行の時刻で決まる
 */
export const e2eeKeySets = pgTable("e2ee_key_sets", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  // 鍵の世代。準備で 1、作り直しで 1 つ上げる。AK・DK の版と同じ
  generation: integer("generation").notNull().default(1),
  // SHA-256(authKey) の base64url。作り直しの後、次の準備までは NULL（鍵なしと同じ扱い）
  authKeyHash: text("auth_key_hash"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  encryptionStartedAt: timestamp("encryption_started_at"),
  migratedAt: timestamp("migrated_at"),
  // 「個人のデータを消して作り直す」の申し込み
  resetRequestedAt: timestamp("reset_requested_at"),
  resetExecuteAfter: timestamp("reset_execute_after"),
  resetCancelledAt: timestamp("reset_cancelled_at"),
})

/**
 * 鍵の包み（`w1.`）。サーバーは中身を読めない
 * - kind: 包む鍵の種類（passkey・recovery・account。#304 で mcp）
 * - ref: credentialId・`recovery`・`account`
 * - target: 中身（account = アカウントの鍵、data = 個人のデータの鍵）
 * 上書きせず、消すときは deletedAt を入れる（30 日残す）
 */
export const e2eeKeyWraps = pgTable(
  "e2ee_key_wraps",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    ref: text("ref").notNull(),
    target: text("target").notNull(),
    targetVersion: integer("target_version").notNull(),
    wrapped: text("wrapped").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
  },
  (table) => [
    index("e2ee_key_wraps_user_idx").on(table.userId),
    uniqueIndex("e2ee_key_wraps_active_idx")
      .on(table.userId, table.kind, table.ref, table.target, table.targetVersion)
      .where(sql`${table.deletedAt} is null`),
  ]
)

// ============================================================
// 同期エンジン
// ============================================================

/**
 * 同期操作ログ
 * クライアントからの同期操作を記録
 */
export const syncOperations = pgTable(
  "sync_operations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    entity: text("entity").notNull(), // 'item' | 'tag' | 'list' | 'listItem' | 'history'
    entityId: text("entity_id").notNull(),
    operation: text("operation").notNull(), // 'create' | 'update' | 'delete'
    payload: encryptedText("sync_operations", "payload").notNull(), // JSON文字列
    localId: text("local_id"), // ローカルUUID（マージ時のマッピング用）
    syncedAt: timestamp("synced_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("sync_operations_user_idx").on(table.userId, table.syncedAt),
    index("sync_operations_entity_idx").on(table.entity, table.entityId),
  ]
)
