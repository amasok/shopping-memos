import { TRPCError } from "@trpc/server"
import { DepartedUserError, DuplicateIdError, RowNotFoundError } from "@/infrastructure/db/errors"
import { E2eeError } from "@/modules/e2ee/application/services/keySetGuards"
import {
  AccountDeletionRequestError,
  EmailChangeError,
  GroupNameRejectedError,
  GroupOwnerRemovalError,
} from "@/modules/identity/domain/errors"
import { McpTokenError } from "@/modules/mcp/domain/errors"
import { ClientTooOldError } from "@/modules/sync/application/e2eeRules"
import { InvalidCursorError, MergeTimedOutError } from "@/modules/sync/application/errors"
import { E2EE_ERRORS, type E2eeErrorCode } from "@/shared/schemas/e2ee"
import { EMAIL_CHANGE_ERRORS, type EmailChangeErrorCode } from "@/shared/schemas/emailChange"
import { CLIENT_TOO_OLD, MERGE_TIMED_OUT } from "@/shared/schemas/sync"

/** ログインしていない呼び出しに返す文言 */
export const LOGIN_REQUIRED_MESSAGE = "ログインが必要です"

/**
 * 本番で、予期しないエラー（INTERNAL_SERVER_ERROR）のメッセージに代えて返す文言（#135）
 */
export const INTERNAL_ERROR_MESSAGE = "サーバーでエラーが発生しました。時間をおいて、もう一度お試しください"

type Shape = { message: string; data: { stack?: string } }

/**
 * tRPC のエラー応答を整える（#135）
 *
 * 本番では:
 * - INTERNAL_SERVER_ERROR のメッセージを汎用の文言にする。DB のエラー（"Failed query: select ... params: <ユーザー ID>"）
 *   などがそのまま返ると、スキーマや内部の ID が漏れる。詳細はサーバーのログ（route の onError）にだけ残す
 * - stack を返さない
 *
 * 意図して投げた TRPCError（BAD_REQUEST・NOT_FOUND・FORBIDDEN など）のメッセージは、画面に出すためそのまま返す
 */
export function formatErrorShape<S extends Shape>(
  shape: S,
  error: Pick<TRPCError, "code">,
  { isProduction }: { isProduction: boolean }
): S {
  if (!isProduction) return shape
  // stack を除いた data（data 自体は code・httpStatus・path を含むので残す）
  const data = { ...shape.data }
  delete data.stack
  return {
    ...shape,
    message: error.code === "INTERNAL_SERVER_ERROR" ? INTERNAL_ERROR_MESSAGE : shape.message,
    data,
  }
}

type Code = TRPCError["code"]

/** E2eeError の符号ごとの code。message は符号だけ（#299・#300） */
const E2EE_CODES: Record<E2eeErrorCode, Code> = {
  [E2EE_ERRORS.keysExist]: "CONFLICT",
  [E2EE_ERRORS.noKeys]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.keyOutdated]: "CONFLICT",
  [E2EE_ERRORS.authKeyInvalid]: "FORBIDDEN",
  [E2EE_ERRORS.wrapExists]: "CONFLICT",
  [E2EE_ERRORS.wrapNotFound]: "NOT_FOUND",
  [E2EE_ERRORS.passkeyNotFound]: "NOT_FOUND",
  [E2EE_ERRORS.startEncryptionOff]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.notStarted]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.migrationIncomplete]: "CONFLICT",
  [E2EE_ERRORS.resetNotRequested]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.resetTooEarly]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.resetExpired]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.resetCooldown]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.publicKeyInvalid]: "BAD_REQUEST",
  [E2EE_ERRORS.identityMissing]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.identityChanged]: "CONFLICT",
  [E2EE_ERRORS.identityProofInvalid]: "FORBIDDEN",
  [E2EE_ERRORS.groupNotMember]: "FORBIDDEN",
  [E2EE_ERRORS.groupEncryptionOff]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupNotReady]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupAlreadyStarted]: "CONFLICT",
  [E2EE_ERRORS.groupNotStarted]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupMembersChanged]: "CONFLICT",
  [E2EE_ERRORS.groupKeyOutdated]: "CONFLICT",
  [E2EE_ERRORS.groupAccessInvalid]: "FORBIDDEN",
  [E2EE_ERRORS.groupKeyWaiting]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupKeyExists]: "CONFLICT",
  [E2EE_ERRORS.groupNotOwner]: "FORBIDDEN",
  [E2EE_ERRORS.groupAlreadyMember]: "CONFLICT",
  [E2EE_ERRORS.groupInviteLimit]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupInviteInvalid]: "BAD_REQUEST",
  [E2EE_ERRORS.groupRequestNotFound]: "NOT_FOUND",
  [E2EE_ERRORS.groupQrInvalid]: "BAD_REQUEST",
  [E2EE_ERRORS.groupLastKeyHolder]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupDeleteLosesData]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupNotMigrated]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupAgentsOff]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.agentsServerOff]: "PRECONDITION_FAILED",
}

/** EmailChangeError の符号ごとの code（#462） */
const EMAIL_CHANGE_CODES: Record<EmailChangeErrorCode, Code> = {
  [EMAIL_CHANGE_ERRORS.same]: "BAD_REQUEST",
  [EMAIL_CHANGE_ERRORS.tooSoon]: "TOO_MANY_REQUESTS",
  [EMAIL_CHANGE_ERRORS.expired]: "PRECONDITION_FAILED",
  [EMAIL_CHANGE_ERRORS.invalidCode]: "BAD_REQUEST",
  [EMAIL_CHANGE_ERRORS.inUse]: "CONFLICT",
}

type ClientError = { code: Code; message: string }
type Rule = (error: unknown) => ClientError | null

/** 型が合えば、その code で返す。message を渡さなければ、エラーの message をそのまま見せる */
function rule<E extends Error>(
  type: new (...args: never[]) => E,
  code: Code | ((error: E) => Code),
  message?: string
): Rule {
  return (error) =>
    error instanceof type
      ? { code: typeof code === "function" ? code(error) : code, message: message ?? error.message }
      : null
}

/**
 * domain・リポジトリのエラーと、端末に返す code・message の対応（#388）。どの手続きでも同じになる。
 * 端末は message の符号で動きを変えるので、値を変えない。message に、値・鍵・ID を入れるエラーは足さない
 */
const CLIENT_ERRORS: readonly Rule[] = [
  // 更新・削除の対象がない・削除済み・スコープ外（#62 O3b）
  rule(RowNotFoundError, "NOT_FOUND"),
  // クライアントで採番した ID が使用済み（#62 O3b）
  rule(DuplicateIdError, "CONFLICT"),
  rule(E2eeError, (error) => E2EE_CODES[error.code]),
  // 外部のエージェントのトークンの発行（#304）
  rule(McpTokenError, "PRECONDITION_FAILED"),
  // 切り替え済みのグループへの平文の名前など（#300）
  rule(GroupNameRejectedError, "CONFLICT"),
  rule(GroupOwnerRemovalError, "BAD_REQUEST"),
  // 退会の申し込みの内容の誤り（#360）
  rule(AccountDeletionRequestError, "PRECONDITION_FAILED"),
  rule(EmailChangeError, (error) => EMAIL_CHANGE_CODES[error.code]),
  // 対応外の版と、暗号化したグループに入った利用者の版 3（#299・#300）。端末は同期を止め、キューを残す
  rule(ClientTooOldError, "PRECONDITION_FAILED", CLIENT_TOO_OLD),
  // 退会の実行と重なった同期の書き込み（#360）。端末ではセッション切れと同じ扱いになる
  rule(DepartedUserError, "UNAUTHORIZED", LOGIN_REQUIRED_MESSAGE),
  rule(InvalidCursorError, "BAD_REQUEST"),
  // 時間の上限を超えて取り消した取り込み（#404）。408 はブラウザーが自動で送り直すことがあるので使わない
  rule(MergeTimedOutError, "SERVICE_UNAVAILABLE", MERGE_TIMED_OUT),
]

/**
 * 手続きの中で投げられたエラーを、上の表で端末に見せる tRPC のエラーに変える。表にないものは null
 * （INTERNAL_SERVER_ERROR のまま。本番では formatErrorShape が中身を隠す）
 */
export function toClientError(error: TRPCError): TRPCError | null {
  const { cause } = error
  for (const match of CLIENT_ERRORS) {
    const found = match(cause)
    if (found) return new TRPCError({ ...found, cause })
  }
  return null
}
