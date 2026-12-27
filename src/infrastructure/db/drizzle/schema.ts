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
    // Auth.js 用（timestamp）。使っていない。contract（#61 A6 の残り）で削除する
    emailVerified: timestamp("email_verified"),
    // Better Auth 用（boolean。#61 A2 の expand で追加し、email_verified から写した）
    emailVerifiedFlag: boolean("email_verified_flag").default(false).notNull(),
    image: text("image"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    // 最後に使った日時（ログインと、1 日に 1 回までの、セッションの延長・sync.pull・sync.push。断る古い版も含む）。移行しない利用者のデータを期限で消すときの起点（#299 の段階 6）
    lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("users_email_hash_idx").on(table.emailHash)]
)

// ------------------------------------------------------------
// Better Auth（#61。docs/features/passkey-email-auth.md の「### DB スキーマ」）
// A2 の expand で追加。Auth.js のテーブル（accounts / sessions / verification_tokens。0014 の migration で消した）と
// 重ならないよう、auth_ を付けた名前にした。key は Better Auth のフィールド名に合わせる（drizzleAdapter が key で引く）
// ------------------------------------------------------------

/**
 * Better Auth のセッション（データベースセッション）。
 * IP と User-Agent は暗号文（#306）。読めない値が入っていると、そのセッションの要求が全部失敗する。
 * 平文で残っていた値は 0013 の migration で NULL にした
 */
export const authSessions = pgTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    ipAddress: encryptedText("auth_sessions", "ip_address"),
    userAgent: encryptedText("auth_sessions", "user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (table) => [index("auth_sessions_user_idx").on(table.userId)]
)

/**
 * プッシュ通知の送り先（#376 の D6）。端末ごとに 1 行
 * - sessionId: 登録した端末のセッション。ログアウト・退会・期限切れでセッションが消えると、一緒に消える。
 *   利用者は、食い違わないように、ここには持たずにセッションから引く
 * - endpoint・p256dh・auth: ブラウザが発行した送り先の URL と鍵
 * - endpointHash: 送り先の HMAC（keyedHash.ts の pushEndpoint）。同じ端末を 1 行にする
 * - environment: 登録を受けた環境。本番の写しの DB から本番の端末に送らないように、今の環境と同じ行にだけ送る
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => authSessions.id, { onDelete: "cascade" }),
    endpoint: encryptedText("push_subscriptions", "endpoint").notNull(),
    p256dh: encryptedText("push_subscriptions", "p256dh").notNull(),
    auth: encryptedText("push_subscriptions", "auth").notNull(),
    endpointHash: text("endpoint_hash").notNull(),
    environment: text("environment").notNull(),
    registeredAt: timestamp("registered_at").notNull(),
  },
  (table) => [
    index("push_subscriptions_session_idx").on(table.sessionId),
    uniqueIndex("push_subscriptions_endpoint_hash_idx").on(table.endpointHash),
  ]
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
    value: encryptedText("auth_verifications", "value").notNull(),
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
 * - ip_hash: ip の HMAC（crypto/keyedHash.ts）。回数の計算・照合はこの列だけで行い、ip は読まない。
 *   'legacy' は、暗号化の切り替えの前の行（0013 の migration で入れた。30 日で消える）
 * - kind: sent（送信）/ attempted（照合の前に記録）/ locked / unlocked / notified（本人への制限の通知）/ alerted（管理者への知らせ）
 *   / group_invite_requested（グループの招待のメールを頼んだ人）/ group_invite_sent（その宛先。#300。design-invite.md の「送信の記録」）
 * 判定には直近 24 時間、保持は 30 日
 */
export const otpEvents = pgTable(
  "otp_events",
  {
    id: text("id").primaryKey(),
    emailHash: text("email_hash"),
    ip: encryptedText("otp_events", "ip").notNull(),
    ipHash: text("ip_hash").notNull(),
    kind: text("kind").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("otp_events_email_kind_created_idx").on(table.emailHash, table.kind, table.createdAt),
    // もう使わない（ip は暗号文で、条件に使わない）。消すのは #306 の後の別の Issue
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
      sql`${table.kind} in ('sent', 'attempted', 'locked', 'unlocked', 'notified', 'alerted', 'passkey_registered', 'passkey_notified', 'group_invite_requested', 'group_invite_sent')`
    ),
    check("otp_events_email_hash_check", sql`${table.kind} = 'alerted' or ${table.emailHash} is not null`),
  ]
)

/**
 * ログイン履歴（#306 の D5）。ログインに成功してセッションを作るたびに 1 件。不正ログインの調査で見るためだけに持つ
 * - ip・user_agent: 暗号文。IP が取れなければ 'unknown'、User-Agent がなければ空文字を暗号化する
 * - user_id か email_hash のどちらか 1 つだけを持つ。退会した人の行は、user_id を外して
 *   email_hash（users.email_hash の値）に替えて残す（#360 の D7）。user_id が残っている行は、利用者と一緒に消える
 * 保持は 90 日（loginHistoryPolicy.ts）
 */
export const loginEvents = pgTable(
  "login_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    emailHash: text("email_hash"),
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
    check("login_events_subject_check", sql`(${table.userId} is null) <> (${table.emailHash} is null)`),
  ]
)

/**
 * 運営者が認証の記録を復号して見た記録（#306 の D7）
 * - reason: 見た理由。ip: 要求元。どちらも暗号文
 * - user_id か email_hash のどちらか 1 つだけを持つ。退会した人の記録を見たときは email_hash（users.email_hash と同じ計算。#360 の D7）
 * 保持は 365 日（loginHistoryPolicy.ts）
 */
export const authRecordViews = pgTable(
  "auth_record_views",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    emailHash: text("email_hash"),
    reason: encryptedText("auth_record_views", "reason").notNull(),
    ip: encryptedText("auth_record_views", "ip").notNull(),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    index("auth_record_views_user_created_idx").on(table.userId, table.createdAt),
    // 全利用者の直近の閲覧の件数と、期限の掃除に使う
    index("auth_record_views_created_idx").on(table.createdAt),
    check("auth_record_views_subject_check", sql`(${table.userId} is null) <> (${table.emailHash} is null)`),
  ]
)

/**
 * ログイン用のメールアドレスを変えた記録（#462）。乗っ取りの調査で、前のアドレスから今の利用者をたどる
 * - previous_email_hash: 変える前のアドレス。users.email_hash と同じ計算（平文は残さない）
 * - user_id か email_hash のどちらか 1 つだけを持つ。退会すると user_id を外し、そのときのアドレスの email_hash に替える（login_events と同じ）
 * 保持は 90 日（loginHistoryPolicy.ts）
 */
export const emailChanges = pgTable(
  "email_changes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    emailHash: text("email_hash"),
    previousEmailHash: text("previous_email_hash").notNull(),
    ip: encryptedText("email_changes", "ip").notNull(),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    index("email_changes_previous_idx").on(table.previousEmailHash),
    index("email_changes_user_idx").on(table.userId),
    index("email_changes_email_hash_idx").on(table.emailHash),
    index("email_changes_created_idx").on(table.createdAt),
    check("email_changes_subject_check", sql`(${table.userId} is null) <> (${table.emailHash} is null)`),
  ]
)

/**
 * 退会の申し込み（#360 の D2）。1 人に 1 つ。取り消すと行を消し、実行すると利用者と一緒に消える
 * - executeAfter: 実行してよい時刻（申し込みの 7 日後。延びることがある）
 * - groupChoices: オーナーのグループの行き先。読み書きのときに zod で確かめる（中の ID に外部キーはない）
 * - warnedGroupIds: 鍵を持つ最後の人が抜けることを、残る人に知らせたグループ
 * - environment: 申し込みを受けた環境（VERCEL_ENV。なければ local）。本番の写しの DB を使う Preview が、本番の申し込みを実行しないため
 */
export const accountDeletions = pgTable(
  "account_deletions",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    requestedAt: timestamp("requested_at").notNull(),
    executeAfter: timestamp("execute_after").notNull(),
    groupChoices: jsonb("group_choices").notNull(),
    warnedGroupIds: text("warned_group_ids").array().notNull(),
    environment: text("environment").notNull(),
  },
  (table) => [index("account_deletions_execute_after_idx").on(table.executeAfter)]
)

/**
 * アプリの中のお知らせ（#376 の D2）。書くのは runWithNotices だけ。起きてから 90 日で消す
 * - kind: notificationKinds.ts の種類。種類を足すたびに制約を作り直さないように、CHECK は付けない
 * - groupId: グループに関わらない種類と、相手がまだ ID を知らない種類では空文字。消えたグループの知らせも残すので、外部キーは付けない
 * - itemCount: 外部のエージェントの操作の件数（#433）。ほかの種類と、列を足す前の行では空
 * - details: エージェントがグループの商品を操作したお知らせ（#428）だけが持つ、人ごとの内訳（agentActivity.ts の AgentActivity の配列）。
 *   操作した人の ID と件数と、グループの鍵で暗号化した（`e1.g`）、消した商品の名前。サーバーの鍵の層（`s1.`）は重ねない
 * - createdAt: ミリ秒まで。端末が受け取った値と同じかを、「見た」にするときに比べる
 * グループ・人・商品の名前、メールアドレスは入れない。相手の ID は、details のほかには入れない
 */
export const notifications = pgTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    groupId: text("group_id").default("").notNull(),
    itemCount: integer("item_count"),
    details: jsonb("details"),
    createdAt: timestamp("created_at", { precision: 3 }).notNull(),
    readAt: timestamp("read_at", { precision: 3 }),
  },
  (table) => [
    index("notifications_user_created_idx").on(table.userId, table.createdAt),
    index("notifications_created_idx").on(table.createdAt),
    // 見ていない行は、同じ人・同じ種類・同じグループで 1 つだけ
    uniqueIndex("notifications_unread_unique")
      .on(table.userId, table.kind, table.groupId)
      .where(sql`${table.readAt} is null`),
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
    // 暗号化の状態（#300。design-migration.md の「グループの状態」）。どれも NULL なら平文のグループ
    // 今の鍵の ID（e2ee_group_keys.id）
    currentKeyId: text("current_key_id"),
    encryptionStartedAt: timestamp("encryption_started_at"),
    migratedAt: timestamp("migrated_at"),
    // メンバーが抜けて、鍵の入れ替えを待っている
    rotationNeededAt: timestamp("rotation_needed_at"),
    // 外部のエージェントに使わせる設定（#428）。オーナーがオンにした時刻で、NULL ならオフ。使えるのは、
    // 今いるメンバーの全員が許可している（group_members.agents_allowed_at）ときだけ
    agentsRequestedAt: timestamp("agents_requested_at"),
    // オーナーが、エージェントに商品の削除も許した時刻。NULL ならオフ
    agentsDeleteAllowedAt: timestamp("agents_delete_allowed_at"),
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
    // この人が、外部のエージェントに使わせることを許可した時刻（#428）。抜けると行と一緒に消える
    agentsAllowedAt: timestamp("agents_allowed_at"),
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
  (table) => [
    primaryKey({ columns: [table.itemId, table.tagId] }),
    // タグを消すときの cascade が、表全体を読まずに行を探せるように（退会はタグをまとめて消す。#360）
    index("item_tags_tag_id_idx").on(table.tagId),
  ]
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
  // 暗号化したグループに一度でも入った時刻（#300）。グループが消えても残す（個人の行に `e1.g` が残るため）
  groupEncryptedAt: timestamp("group_encrypted_at"),
})

/**
 * 鍵の包み（`w1.`）。サーバーは中身を読めない
 * - kind: 包む鍵の種類（passkey・recovery・account。外部のエージェントの包みは mcp_tokens に置く）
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

/**
 * 移行しない利用者の個人のデータを、期限で消す前の知らせの記録（#299 の段階 6。design-dormant.md）。
 * 送れたと確かめてから入れる。宛先は残さない
 * - kind: 30d（30 日前）・7d（7 日前）
 * - sentAt: 送り始めた時刻。これより後に使った・個人の行が変わったときは、送っていないものとして扱う
 */
export const dormantPurgeNotices = pgTable(
  "dormant_purge_notices",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"30d" | "7d">().notNull(),
    sentAt: timestamp("sent_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.kind] }),
    check("dormant_purge_notices_kind_check", sql`${table.kind} in ('30d', '7d')`),
  ]
)

/**
 * 外部のエージェントのトークン（#304。openspec の 304-mcp-server の design.md の D2）。トークンの秘密は置かない
 * - id: トークンの ID（端末が作る UUID）
 * - proofHash: 秘密から導いた「証しの値」の SHA-256
 * - wrappedDataKey: 秘密から導いた鍵で包んだ、個人のデータの鍵（`w1.`）。期限が切れたら NULL にする
 * - keyGeneration: 包んだときの個人の鍵の世代
 * - scopes: 許すこと（read・write・delete・groups）
 * - environment: 発行した環境（VERCEL_ENV。なければ local）。本番の写しの DB を使う Preview で、本番のトークンを使わせないため
 * 取り消しと鍵の作り直しでは、行ごとすぐ消す
 */
export const mcpTokens = pgTable(
  "mcp_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: encryptedText("mcp_tokens", "name").notNull(),
    proofHash: text("proof_hash").notNull(),
    wrappedDataKey: encryptedText("mcp_tokens", "wrapped_data_key"),
    keyGeneration: integer("key_generation").notNull(),
    scopes: text("scopes").array().notNull(),
    environment: text("environment").notNull(),
    createdAt: timestamp("created_at").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    lastUsedAt: timestamp("last_used_at"),
  },
  (table) => [
    index("mcp_tokens_user_idx").on(table.userId),
    // 期限の掃除に使う
    index("mcp_tokens_expires_idx").on(table.expiresAt),
  ]
)

// ------------------------------------------------------------
// グループのデータの E2EE（#300。design.md の D2）。鍵そのものは置かない
// ------------------------------------------------------------

/**
 * 利用者の公開鍵の組（グループの鍵を受け取るため）。利用者ごとに 1 行
 * - generation: 個人の鍵の世代（e2ee_key_sets.generation と同じでなければ使わない）
 * - wrappedPrivateKey: 本人の DK で包んだ秘密鍵（`w1.`）
 * - proofHash: 秘密鍵から導いた「本人の値」の SHA-256
 */
export const e2eeIdentityKeys = pgTable("e2ee_identity_keys", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  generation: integer("generation").notNull(),
  publicKey: text("public_key").notNull(),
  wrappedPrivateKey: text("wrapped_private_key").notNull(),
  proofHash: text("proof_hash").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
})

/**
 * グループの鍵（中身は置かない）。使われなくなっても消さない
 * - id: 鍵の ID（値の `e1.g<鍵の ID>` に入る）
 * - groupId: 外部キーにしない。グループを消した後も、残った行を読むために残す
 * - previousWrapped: この鍵で包んだ 1 つ前の版の鍵（版 1 は NULL）
 * - accessHash: 鍵から導いた「通行の値」の SHA-256
 */
export const e2eeGroupKeys = pgTable(
  "e2ee_group_keys",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id").notNull(),
    version: integer("version").notNull(),
    previousWrapped: text("previous_wrapped"),
    accessHash: text("access_hash").notNull(),
    // 作った人がいなくなっても、ほかのメンバーが使う鍵は残す
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("e2ee_group_keys_group_version_idx").on(table.groupId, table.version)]
)

/**
 * メンバーごとの、グループの鍵の包み
 * - sealed: 公開鍵で包んで届いたもの（`g1.`）。selfWrapped: 本人の DK で包み直したもの（`w1.`）。どちらかは必ずある
 * - memberProof: 包んだときの公開鍵の証し（グループの鍵で作った HMAC）
 */
export const e2eeGroupKeyWraps = pgTable(
  "e2ee_group_key_wraps",
  {
    keyId: text("key_id")
      .notNull()
      .references(() => e2eeGroupKeys.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sealed: text("sealed"),
    selfWrapped: text("self_wrapped"),
    memberProof: text("member_proof").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.keyId, table.userId] }),
    index("e2ee_group_key_wraps_user_idx").on(table.userId),
    check("e2ee_group_key_wraps_wrap_check", sql`${table.sealed} is not null or ${table.selfWrapped} is not null`),
  ]
)

/**
 * QR コードの招待（10 分）
 * - lookupHash: QR の秘密から導いた「照合の値」の SHA-256。秘密そのものは届かない
 * - wrapped: QR の秘密から導いた鍵で包んだ、グループの鍵（keyId の鍵）
 */
export const groupQrInvites = pgTable(
  "group_qr_invites",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    lookupHash: text("lookup_hash").notNull(),
    keyId: text("key_id")
      .notNull()
      .references(() => e2eeGroupKeys.id, { onDelete: "cascade" }),
    wrapped: text("wrapped").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (table) => [
    uniqueIndex("group_qr_invites_lookup_idx").on(table.lookupHash),
    index("group_qr_invites_group_idx").on(table.groupId),
    // 期限の掃除に使う
    index("group_qr_invites_expires_idx").on(table.expiresAt),
  ]
)

/**
 * メールの招待（7 日）
 * - emailHash: 正規化したアドレスの HMAC（users.email_hash と同じ作り方）。招待された人を探すときはこの列で引く
 * - email: 暗号文。オーナーに見せるためだけに持つ
 */
export const groupEmailInvites = pgTable(
  "group_email_invites",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    emailHash: text("email_hash").notNull(),
    email: encryptedText("group_email_invites", "email").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (table) => [
    uniqueIndex("group_email_invites_group_email_idx").on(table.groupId, table.emailHash),
    // ログイン中の人あての招待を探す
    index("group_email_invites_email_idx").on(table.emailHash),
    // 期限の掃除に使う
    index("group_email_invites_expires_idx").on(table.expiresAt),
  ]
)

/**
 * 参加（join）と、鍵の渡し直し（rekey）の申し込み。グループと利用者の組に 1 つ
 * - publicKey: 申し込んだときの公開鍵。承認するときに、今の登録と同じことを確かめる
 * - agentsAcknowledged: 参加を申し込むときに、外部のエージェントを使うグループだと見せたか（#428）
 */
export const groupJoinRequests = pgTable(
  "group_join_requests",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    publicKey: text("public_key").notNull(),
    requestedAt: timestamp("requested_at").defaultNow().notNull(),
    agentsAcknowledged: boolean("agents_acknowledged").default(false).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.userId] }),
    index("group_join_requests_user_idx").on(table.userId),
    check("group_join_requests_kind_check", sql`${table.kind} in ('join', 'rekey')`),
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
