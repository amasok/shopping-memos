/** カーソルの不正（形が壊れている・改ざん）。tRPC の error-format で BAD_REQUEST にする */
export class InvalidCursorError extends Error {
  constructor() {
    super("カーソルが不正です")
    this.name = "InvalidCursorError"
  }
}

/**
 * 同期の行の書き込みが時間の上限を超えたので、トランザクションを取り消した（withinSyncWriteWindow）。
 * sync.push では予期しないエラー（500）のまま返り、端末がまとめて再送する。sync.merge は MergeTimedOutError に変える
 */
export class SyncWriteTimedOutError extends Error {
  constructor() {
    super("同期の書き込みに時間がかかりすぎたため、取り消しました")
    this.name = "SyncWriteTimedOutError"
  }
}

/** 取り込みが時間の上限を超えたので、全部を取り消した（#404）。tRPC の error-format で MERGE_TIMED_OUT にする */
export class MergeTimedOutError extends Error {
  constructor() {
    super("取り込みに時間がかかりすぎたため、取り消しました")
    this.name = "MergeTimedOutError"
  }
}
