import type { Bytes } from "./bytes"

/**
 * 平文・暗号化した値・鍵の種類の、型だけの印（#388）。取り違えると型検査で止まる。実行時には何も残らない。
 * 印を付ける（as で言い換える）のは、このフォルダの、値や鍵を作る・確かめる・解く関数だけ。外では as で付けない
 */

declare const sealedMark: unique symbol
declare const keyMark: unique symbol

// ---- 値 ----

/** encryptValue が作った `e1.` の値 */
export type SealedValue = string & { readonly [sealedMark]: "sealed" }
/** decryptValue が解いた平文 */
export type OpenedValue = string & { readonly [sealedMark]: "opened" }

/**
 * 平文を受け取る所と、`e1.` の値を受け取る所の型。逆の印の付いた値を断る。
 * 入力や DB から来た、印のない string はどちらにも通る（`e1.` の形かは、decryptValue が実行時に確かめる）
 */
export type PlainText = string & { readonly [sealedMark]?: "opened" }
export type SealedText = string & { readonly [sealedMark]?: "sealed" }

// ---- 生の鍵（32 バイト） ----

/** 全体の写し（引数なしの slice）は、同じ種類の鍵のまま。一部を取り出したものは、印のない Bytes になる */
type MarkedBytes<Kind extends string> = { readonly [keyMark]: Kind; slice(): MarkedBytes<Kind> } & Bytes

/** 包む鍵で包む、生の鍵の種類（account = AK、data = DK） */
export type WrappedKind = "account" | "data"
/** 包む鍵で包める、生の鍵 */
export type RawKey<Kind extends WrappedKind> = MarkedBytes<Kind>
/** アカウントの鍵（AK） */
export type AccountKeyBytes = RawKey<"account">
/** 個人のデータの鍵（DK） */
export type DataKeyBytes = RawKey<"data">
/** グループの鍵（GK） */
export type GroupKeyBytes = MarkedBytes<"group">

/** 鍵を導く元の秘密（PRF の値・復旧キー・トークンや QR の秘密）。AK・DK・GK だけを断る */
export type SecretBytes = Bytes & { readonly [keyMark]?: never }

// ---- WebCrypto の鍵 ----

type MarkedKey<Kind> = CryptoKey & { readonly [keyMark]: Kind }

/** 個人のデータの鍵（DK）。個人の値の暗号化と、本人あての包みに使う */
export type DataKey = MarkedKey<"data">
/** グループの鍵（GK）から導いた、値の鍵 */
export type GroupDataKey = MarkedKey<"group-value">
/** Kind の生の鍵を包む鍵（KEK） */
export type WrappingKey<Kind extends WrappedKind> = MarkedKey<{ readonly wraps: Kind }>
/** 端末の DB に置く、取り出せる AK。暗号化には使わない */
export type StoredAccountKey = MarkedKey<"stored-account">
/** 作り直しの写しを暗号化する、端末だけの鍵 */
export type DeviceCopyKey = MarkedKey<"device-copy">
/** エージェントの要求の ID を作る HMAC の鍵 */
export type McpRequestKey = MarkedKey<"mcp-request">
