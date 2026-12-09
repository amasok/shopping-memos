import { z } from "./z"

/**
 * パスキーの名前の検証（#61 A5。change 61-a5-passkey の design の D4）
 *
 * 表示名（profile.ts の displayNameSchema）と同じ規則で、上限だけ違う:
 * NFKC → 前後の空白を除く → 改行・制御文字（Cc・Zl・Zp）と Unicode の書式の文字（Cf）を含まない → 32 文字まで。
 * 名前がない（未指定・空・空白だけ・見えない文字だけ）ときは「パスキー」にする。文字数はコードポイントで数える
 */

export const DEFAULT_PASSKEY_NAME = "パスキー"
export const PASSKEY_NAME_MAX_LENGTH = 32

const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

/**
 * 見えない文字（#271。表示名の #247 と同じ）。ハングルの埋め字（U+3164 など）の Default_Ignorable_Code_Point、
 * ブライユの空白（U+2800）、空白。これらだけの名前は一覧で空に見えるので、名前がないものとして扱う
 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}⠀\s]/gu

export const passkeyNameSchema = z
  .string()
  .optional()
  .transform((value) => (value ?? "").normalize("NFKC").trim())
  .superRefine((value, ctx) => {
    if (CONTROL_OR_FORMAT.test(value)) {
      ctx.addIssue({ code: "custom", message: "使えない文字が含まれています" })
    } else if ([...value].length > PASSKEY_NAME_MAX_LENGTH) {
      ctx.addIssue({ code: "custom", message: `パスキーの名前は ${PASSKEY_NAME_MAX_LENGTH} 文字までです` })
    }
  })
  .transform((value) => (value.replace(INVISIBLE, "") ? value : DEFAULT_PASSKEY_NAME))
