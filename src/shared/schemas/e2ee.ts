import { z } from "./z"
import { TEXT_LIMITS } from "./limits"

/**
 * 個人のデータの E2EE（#299）の値の形と大きさの上限。サーバーの検証と端末で共用する。
 * サーバーは中身を読めないので、ここで見るのは形と大きさだけ（design.md の D3）
 */

/**
 * 端末で暗号化した値の印。本体は base64url(IV ‖ 暗号文 ‖ タグ)
 * - 個人の鍵の値: `e1.p<版>.<本体>`
 * - グループの鍵の値（#300）: `e1.g<鍵の ID>.<本体>`
 */
export const E1_PREFIX = "e1."
const E1_PATTERN = /^e1\.(?:p([1-9][0-9]*)|g([A-Za-z0-9_-]{16}))\.([A-Za-z0-9_-]+)$/

/** グループの鍵の ID（96 ビットの乱数の base64url。E1_PATTERN の `g` の後と同じ） */
export const GROUP_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{16}$/
/** AES-GCM の IV（12 バイト）とタグ（16 バイト） */
export const ENVELOPE_OVERHEAD_BYTES = 28
/** 鍵の版（世代）の上限。DB の integer に収まる値だけを版として扱う */
export const MAX_KEY_VERSION = 2 ** 31 - 1

/**
 * 暗号化する列の平文の上限（UTF-8 のバイト数）。今の文字数の上限（UTF-16 の単位）の 3 倍なので、
 * 文字数の上限に収まる値はすべて通る
 */
export const TEXT_BYTE_LIMITS = {
  itemName: TEXT_LIMITS.itemName * 3,
  listName: TEXT_LIMITS.listName * 3,
  listItemName: TEXT_LIMITS.listItemName * 3,
  tagName: TEXT_LIMITS.tagName * 3,
  groupName: TEXT_LIMITS.groupName * 3,
  location: TEXT_LIMITS.location * 3,
  memo: TEXT_LIMITS.memo * 3,
} as const

/** 暗号化する列ごとの平文の上限（SQL のテーブル名・列名） */
export const ENCRYPTED_COLUMN_BYTE_LIMITS = {
  items: { name: TEXT_BYTE_LIMITS.itemName, memo: TEXT_BYTE_LIMITS.memo },
  tags: { name: TEXT_BYTE_LIMITS.tagName },
  shopping_lists: { name: TEXT_BYTE_LIMITS.listName, location: TEXT_BYTE_LIMITS.location },
  list_items: { name: TEXT_BYTE_LIMITS.listItemName, memo: TEXT_BYTE_LIMITS.memo },
  groups: { name: TEXT_BYTE_LIMITS.groupName },
} as const

/** 最後の文字の余りのビットが 0 になる文字（文字数を 4 で割った余りごと） */
const BASE64URL_LAST_CHARS: Record<number, string | undefined> = { 2: "AQgw", 3: "AEIMQUYcgkosw048" }

/** base64url（詰め物なし）の値の元のバイト数。あり得ない長さか、余りのビットが 0 でなければ null（端末が復号できない） */
export function base64UrlByteLength(value: string): number | null {
  const rest = value.length % 4
  if (rest === 1) return null
  if (BASE64URL_LAST_CHARS[rest]?.includes(value.slice(-1)) === false) return null
  return Math.floor((value.length * 3) / 4)
}

/** 個人の鍵で暗号化した値 */
export interface PersonalEnvelope {
  scope: "personal"
  /** 鍵の版（個人の鍵の世代） */
  version: number
  /** 本体（IV ‖ 暗号文 ‖ タグ）のバイト数 */
  bodyBytes: number
}

/** グループの鍵で暗号化した値（#300） */
export interface GroupEnvelope {
  scope: "group"
  /** グループの鍵の ID（96 ビットの乱数の base64url） */
  keyId: string
  /** 本体（IV ‖ 暗号文 ‖ タグ）のバイト数 */
  bodyBytes: number
}

export type E1Envelope = PersonalEnvelope | GroupEnvelope

/** `e1.` の値の形を読む。個人の鍵の値かグループの鍵の値かは scope で見分ける。形が合わなければ null（復号はしない） */
export function parseE1Envelope(value: string): E1Envelope | null {
  const match = E1_PATTERN.exec(value)
  if (!match) return null
  const [, versionText, keyId, body] = match
  const bodyBytes = base64UrlByteLength(body)
  if (bodyBytes === null || bodyBytes < ENVELOPE_OVERHEAD_BYTES) return null
  if (keyId !== undefined) return { scope: "group", keyId, bodyBytes }
  const version = Number(versionText)
  return version > MAX_KEY_VERSION ? null : { scope: "personal", version, bodyBytes }
}

/** 個人の鍵の値（`e1.p`）だけを読む。グループの鍵の値（`e1.g`）は null */
export function parsePersonalEnvelope(value: string): PersonalEnvelope | null {
  const envelope = parseE1Envelope(value)
  return envelope?.scope === "personal" ? envelope : null
}

/** 個人の鍵の値（`e1.p`）の形か */
export function isPersonalEnvelope(value: string): boolean {
  return parsePersonalEnvelope(value) !== null
}

/**
 * 暗号化する列の値の大きさと形が正しいか。`e1.` で始まるなら形と本体の大きさ、ほかは平文として UTF-8 のバイト数を見る。
 * 今の鍵の値か・平文を書いてよいかは、利用者とグループの状態を読む側（sync の e2eeRules）で確かめる
 */
export function isWithinEncryptedTextLimit(value: string, maxBytes: number): boolean {
  if (value.startsWith(E1_PREFIX)) {
    const envelope = parseE1Envelope(value)
    return envelope !== null && envelope.bodyBytes <= maxBytes + ENVELOPE_OVERHEAD_BYTES
  }
  // UTF-8 のバイト数は文字数（UTF-16 の単位）以上なので、長すぎる値はバイトに直さずに断る
  return value.length <= maxBytes && new TextEncoder().encode(value).length <= maxBytes
}

/** 暗号化する列（名前・メモ・購入場所）の検証。値はエラーに含めない */
export function encryptedTextSchema(maxBytes: number) {
  return z.string().refine((value) => isWithinEncryptedTextLimit(value, maxBytes), {
    message: `${maxBytes} バイト以内の値か、正しい形の暗号文だけを受け付けます`,
  })
}

// ------------------------------------------------------------
// 鍵の包み（e2ee ルーターの入力）
// ------------------------------------------------------------

/** 画面が思っている利用者の ID。セッションの利用者と違えば、サーバーは SESSION_USER_CHANGED で断る */
export const expectedUserIdSchema = z.string().max(100).optional()
export const SESSION_USER_CHANGED = "SESSION_USER_CHANGED"

/** 鍵の包みの長さの上限（`w1.` を含む文字数） */
export const KEY_WRAP_MAX_LENGTH = 512
/** 1 回の準備で送れるパスキーの包みの数（パスキーの上限と同じ） */
const MAX_PASSKEY_WRAPS = 10

/** `w1.<base64url(IV ‖ 暗号文 ‖ タグ)>` */
export const keyWrapSchema = z
  .string()
  .max(KEY_WRAP_MAX_LENGTH)
  .regex(/^w1\.[A-Za-z0-9_-]+$/)
  .refine((value) => (base64UrlByteLength(value.slice(3)) ?? 0) > ENVELOPE_OVERHEAD_BYTES)

/** 32 バイトの値の base64url（詰め物なし）。最後の文字の余りのビットは 0 */
export const bytes32Schema = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)

/** AK から導いた authKey。ログ・エラーに出さない */
export const authKeySchema = bytes32Schema

/** WebAuthn の credential ID（1023 バイトまで）の base64url */
export const credentialIdSchema = z.string().max(1364).regex(/^[A-Za-z0-9_-]+$/)

const passkeyWrapSchema = z.object({ credentialId: credentialIdSchema, wrapped: keyWrapSchema }).strict()

/**
 * 鍵の準備。復旧キーの包み（AK）と account の包み（AK から導いた鍵で包んだ DK）は必須。
 * strict にして、鍵そのものなど余計な値を受け取らない
 */
export const e2eeSetupInputSchema = z
  .object({
    /** 端末が包みの AAD に入れた版。サーバーの今の世代と違えば断る */
    generation: z.number().int().min(1).max(MAX_KEY_VERSION),
    /** SHA-256(authKey) */
    authKeyHash: bytes32Schema,
    recoveryWrap: keyWrapSchema,
    accountWrap: keyWrapSchema,
    passkeyWraps: z
      .array(passkeyWrapSchema)
      .max(MAX_PASSKEY_WRAPS)
      .refine((wraps) => new Set(wraps.map((w) => w.credentialId)).size === wraps.length)
      .default([]),
    expectedUserId: expectedUserIdSchema,
  })
  .strict()

export type E2eeSetupInput = z.infer<typeof e2eeSetupInputSchema>

export const e2eeAddWrapInputSchema = z
  .object({
    authKey: authKeySchema,
    credentialId: credentialIdSchema,
    wrapped: keyWrapSchema,
    expectedUserId: expectedUserIdSchema,
  })
  .strict()

export const e2eeReplaceRecoveryInputSchema = z
  .object({ authKey: authKeySchema, wrapped: keyWrapSchema, expectedUserId: expectedUserIdSchema })
  .strict()

export const e2eeDeleteWrapInputSchema = z
  .object({ authKey: authKeySchema, wrapId: z.string().uuid(), expectedUserId: expectedUserIdSchema })
  .strict()

// ------------------------------------------------------------
// 既存のデータの移行と、作り直し（e2ee ルーターの入力）
// ------------------------------------------------------------

/** pendingRows で 1 回に返す行・reencrypt で 1 回に送れる行の数 */
export const E2EE_MIGRATION_BATCH = 100
/** `e1.` の値の長さの上限（一番長いメモの暗号文が収まる大きさ）。形と列ごとの大きさは、サーバーが行ごとに確かめる */
const E1_MAX_LENGTH = 8192

/** getKeySet・startEncryption・completeMigration・executeReset の入力 */
export const e2eeExpectedUserInputSchema = z.object({ expectedUserId: expectedUserIdSchema }).strict().optional()

export const e2eePendingRowsInputSchema = z
  .object({
    limit: z.number().int().min(1).max(E2EE_MIGRATION_BATCH).default(E2EE_MIGRATION_BATCH),
    expectedUserId: expectedUserIdSchema,
  })
  .strict()

export const encryptedValue = z.string().max(E1_MAX_LENGTH).optional()

/** 1 つのテーブルの行。values は暗号化する列だけ（ほかの列は strict で断る）で、1 つ以上 */
export function reencryptRow<T extends string, S extends z.ZodRawShape>(table: T, columns: S) {
  return z
    .object({
      table: z.literal(table),
      id: z.string().min(1).max(100),
      /** pendingRows が返した updatedAt（そのまま返す） */
      baseUpdatedAt: z.string().max(40),
      values: z
        .object(columns)
        .strict()
        .refine((values) => Object.values(values).some((value) => value !== undefined)),
    })
    .strict()
}

/** 個人とグループの両方にある表の行 */
export const reencryptRowOptions = [
  reencryptRow("items", { name: encryptedValue, memo: encryptedValue }),
  reencryptRow("tags", { name: encryptedValue }),
  reencryptRow("shopping_lists", { name: encryptedValue, location: encryptedValue }),
  reencryptRow("list_items", { name: encryptedValue, memo: encryptedValue }),
] as const

export const e2eeReencryptInputSchema = z
  .object({
    rows: z
      .array(z.discriminatedUnion("table", reencryptRowOptions))
      .min(1)
      .max(E2EE_MIGRATION_BATCH),
    expectedUserId: expectedUserIdSchema,
  })
  .strict()

export type E2eeReencryptRow = z.infer<typeof e2eeReencryptInputSchema>["rows"][number]

/** 作り直しの申し込みで打つ確認の文字 */
export const E2EE_RESET_CONFIRMATION = "削除"
export const e2eeRequestResetInputSchema = z
  .object({ confirmation: z.literal(E2EE_RESET_CONFIRMATION), expectedUserId: expectedUserIdSchema })
  .strict()
export const e2eeCancelResetInputSchema = z
  .object({ authKey: authKeySchema, expectedUserId: expectedUserIdSchema })
  .strict()

/** 暗号化する列の値を断る理由（sync.push の rejected の reason） */
export const E2EE_WRITE_REJECTIONS = {
  /** 平文のグループの行に `e1.` の値、またはグループの行に個人の鍵の値 */
  notAllowedInGroup: "E2EE_NOT_ALLOWED_IN_GROUP",
  /** 今のグループの鍵でない `e1.g` の値、または鍵の入れ替えを待っているグループへの書き込み（#300） */
  groupKeyOutdated: "E2EE_GROUP_KEY_OUTDATED",
  /** 鍵のない利用者の `e1.` の値 */
  noKeys: "E2EE_NO_KEYS",
  /** 今の世代でない `e1.` の値 */
  keyOutdated: "E2EE_KEY_OUTDATED",
  /** 移行済みの利用者の個人の行か、切り替え済みのグループの行に平文 */
  plaintextRejected: "E2EE_PLAINTEXT_REJECTED",
} as const

export type E2eeWriteRejection = (typeof E2EE_WRITE_REJECTIONS)[keyof typeof E2EE_WRITE_REJECTIONS]

/** e2ee ルーターが返すエラーの符号（TRPCError の message） */
export const E2EE_ERRORS = {
  keysExist: "E2EE_KEYS_EXIST",
  noKeys: "E2EE_NO_KEYS",
  keyOutdated: "E2EE_KEY_OUTDATED",
  authKeyInvalid: "E2EE_AUTH_KEY_INVALID",
  wrapExists: "E2EE_WRAP_EXISTS",
  wrapNotFound: "E2EE_WRAP_NOT_FOUND",
  passkeyNotFound: "E2EE_PASSKEY_NOT_FOUND",
  startEncryptionOff: "E2EE_START_ENCRYPTION_OFF",
  /** まだ暗号化を始めていない（startEncryption の前の移行の操作） */
  notStarted: "E2EE_NOT_STARTED",
  /** 平文の行が残っているので、移行済みにできない */
  migrationIncomplete: "E2EE_MIGRATION_INCOMPLETE",
  /** 作り直しの申し込みがない */
  resetNotRequested: "E2EE_RESET_NOT_REQUESTED",
  /** 申し込みから 7 日たっていない */
  resetTooEarly: "E2EE_RESET_TOO_EARLY",
  /** 実行できる期間を過ぎて、申し込みが無効になった */
  resetExpired: "E2EE_RESET_EXPIRED",
  /** 取り消しから 30 日たっていない */
  resetCooldown: "E2EE_RESET_COOLDOWN",

  // グループの鍵（#300。groupKeys ルーター）
  /** 公開鍵が P-256 の点でない */
  publicKeyInvalid: "E2EE_PUBLIC_KEY_INVALID",
  /** 今の世代の公開鍵を登録していない */
  identityMissing: "E2EE_IDENTITY_MISSING",
  /** ほかの端末が先に公開鍵を登録したか、登録が替わった */
  identityChanged: "E2EE_IDENTITY_CHANGED",
  /** 登録した秘密鍵を持つことを示せない */
  identityProofInvalid: "E2EE_IDENTITY_PROOF_INVALID",
  /** グループがないか、メンバーでない（どちらかは区別しない） */
  groupNotMember: "E2EE_GROUP_NOT_MEMBER",
  /** スイッチが off なので、新しく切り替えを始めない */
  groupEncryptionOff: "E2EE_GROUP_ENCRYPTION_OFF",
  /** 準備がまだのメンバーがいる */
  groupNotReady: "E2EE_GROUP_NOT_READY",
  /** ほかの端末が先に切り替えを始めた */
  groupAlreadyStarted: "E2EE_GROUP_ALREADY_STARTED",
  /** 平文のグループ */
  groupNotStarted: "E2EE_GROUP_NOT_STARTED",
  /** 包みの相手か公開鍵が、今のメンバーと違う（読み直してやり直す） */
  groupMembersChanged: "E2EE_GROUP_MEMBERS_CHANGED",
  /** 今の鍵が替わったか、入れ替えを待っている（読み直してやり直す） */
  groupKeyOutdated: "E2EE_GROUP_KEY_OUTDATED",
  /** 今のグループの鍵を持つことを示せない */
  groupAccessInvalid: "E2EE_GROUP_ACCESS_INVALID",
  /** 今の鍵の包みが本人にない（鍵待ち） */
  groupKeyWaiting: "E2EE_GROUP_KEY_WAITING",
  /** 同じ ID の鍵がある */
  groupKeyExists: "E2EE_GROUP_KEY_EXISTS",

  // グループの招待と参加（#300。groupInvites ルーター。design-invite.md）
  /** オーナーだけができる操作 */
  groupNotOwner: "E2EE_GROUP_NOT_OWNER",
  /** すでにメンバーの人への招待・メンバーからの参加の申し込み */
  groupAlreadyMember: "E2EE_GROUP_ALREADY_MEMBER",
  /** 有効な招待が、グループごとの上限に達している */
  groupInviteLimit: "E2EE_GROUP_INVITE_LIMIT",
  /** 本人あての有効な招待がない（ない・ほかの人あて・期限切れ・取り消しを区別しない） */
  groupInviteInvalid: "E2EE_GROUP_INVITE_INVALID",
  /** 承認できる申し込みがない（取り下げ・期限切れ・承認できる人でない、を区別しない） */
  groupRequestNotFound: "E2EE_GROUP_REQUEST_NOT_FOUND",
  /** 使えない QR コード（理由を区別しない） */
  groupQrInvalid: "E2EE_GROUP_QR_INVALID",
  /** ほかにメンバーがいる間、鍵を持つ最後の人は抜けられない */
  groupLastKeyHolder: "E2EE_GROUP_LAST_KEY_HOLDER",
  /** 鍵待ちのオーナーがグループを消すと、読めなくなるものがある（確かめてから、もう一度送る） */
  groupDeleteLosesData: "E2EE_GROUP_DELETE_LOSES_DATA",

  // グループの商品を外部のエージェントに使わせる設定（#428。groupAgents ルーター）
  /** 暗号化への切り替えが済んでいない */
  groupNotMigrated: "E2EE_GROUP_NOT_MIGRATED",
  /** 設定がオフ */
  groupAgentsOff: "E2EE_GROUP_AGENTS_OFF",
  /** この環境では、外部のエージェントを使えない */
  agentsServerOff: "E2EE_AGENTS_SERVER_OFF",
} as const

export type E2eeErrorCode = (typeof E2EE_ERRORS)[keyof typeof E2EE_ERRORS]
