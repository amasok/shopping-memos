/** PostgreSQL の一意制約違反のエラーコード */
const UNIQUE_VIOLATION = "23505"

type PgLikeError = {
  code?: unknown
  constraint_name?: unknown
  constraint?: unknown
  detail?: unknown
  cause?: unknown
}

/**
 * 一意制約違反か（drizzle は DB のエラーを DrizzleQueryError で包み、元のエラーを cause に入れる）。
 * `hint` を渡すと、制約名か詳細にその文字列（列名など）を含むものだけを対象にする
 */
export function isUniqueViolation(error: unknown, hint?: string): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 3 && current && typeof current === "object"; depth++) {
    const e = current as PgLikeError
    if (e.code === UNIQUE_VIOLATION) {
      if (!hint) return true
      return [e.constraint_name, e.constraint, e.detail].some(
        (v) => typeof v === "string" && v.includes(hint)
      )
    }
    current = e.cause
  }
  return false
}

/**
 * 更新・削除の対象が見つからない（存在しない・論理削除済み・操作したユーザーのスコープ外。#62 O3b）。
 * 3 つを区別しない（他人のデータの有無を漏らさないため）。tRPC のミドルウェアで NOT_FOUND にする
 */
export class RowNotFoundError extends Error {
  constructor(entity: string) {
    super(`${entity}が見つかりません`)
    this.name = "RowNotFoundError"
  }
}

/**
 * 書き込む利用者が、もういない（退会の実行と重なった同期の送信など。#360 の design D6）。
 * セッションも消えているので、tRPC のミドルウェアで UNAUTHORIZED にする。利用者の ID は含めない
 */
export class DepartedUserError extends Error {
  constructor() {
    super("利用者がいません")
    this.name = "DepartedUserError"
  }
}

/**
 * 同期の行の書き込みが時間の上限を超えたので、トランザクションを取り消した（withinSyncWriteWindow）。
 * tRPC では予期しないエラー（500）のまま返り、sync.push と個人の行の暗号化し直しは端末の次の同期が、グループの削除は
 * 利用者がやり直す。退会の実行は次の掃除がやり直す。sync.merge は MergeTimedOutError に変える
 */
export class SyncWriteTimedOutError extends Error {
  constructor() {
    super("同期の書き込みに時間がかかりすぎたため、取り消しました")
    this.name = "SyncWriteTimedOutError"
  }
}

/**
 * 作成時に指定された ID（クライアントで採番した ID）が、すでに使われている（#62 O3b）。
 * 論理削除済みの行の ID も含む。tRPC のミドルウェアで CONFLICT にする
 */
export class DuplicateIdError extends Error {
  constructor(entity: string) {
    super(`この${entity}の ID はすでに使われています`)
    this.name = "DuplicateIdError"
  }
}

/** 主キーの一意制約違反なら DuplicateIdError に変えて投げ、それ以外はそのまま投げる */
export function rethrowDuplicateId(error: unknown, table: string, entity: string): never {
  if (isUniqueViolation(error, `${table}_pkey`)) {
    throw new DuplicateIdError(entity)
  }
  throw error
}

/** ログに残してよい DB エラーの種類（値や detail は含めない） */
export interface DbErrorKind {
  /** PostgreSQL のエラーコード（23505 など）。DB のエラーでなければ undefined */
  code?: string
  constraint?: string
  table?: string
}

/**
 * DB のエラーの種類を取り出す（drizzle が包んだ cause もたどる）。
 * detail や params には値（ユーザー ID など）が入るので、ログには使わない
 */
export function describeDbError(error: unknown): DbErrorKind {
  let current: unknown = error
  for (let depth = 0; depth < 3 && current && typeof current === "object"; depth++) {
    const e = current as PgLikeError & { table_name?: unknown }
    if (typeof e.code === "string") {
      return {
        code: e.code,
        constraint: typeof e.constraint_name === "string" ? e.constraint_name : undefined,
        table: typeof e.table_name === "string" ? e.table_name : undefined,
      }
    }
    current = e.cause
  }
  return {}
}

/** ログ用の 1 行の表記（例: "code=23505 constraint=tags_pkey table=tags"） */
export function formatDbErrorKind(kind: DbErrorKind): string {
  if (!kind.code) return "code=unknown"
  return [`code=${kind.code}`, kind.constraint && `constraint=${kind.constraint}`, kind.table && `table=${kind.table}`]
    .filter(Boolean)
    .join(" ")
}
