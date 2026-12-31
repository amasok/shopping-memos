/** カーソルの不正（形が壊れている・改ざん）。tRPC の error-format で BAD_REQUEST にする */
export class InvalidCursorError extends Error {
  constructor() {
    super("カーソルが不正です")
    this.name = "InvalidCursorError"
  }
}

/** 取り込みが時間の上限を超えたので、全部を取り消した（#404）。tRPC の error-format で MERGE_TIMED_OUT にする */
export class MergeTimedOutError extends Error {
  constructor() {
    super("取り込みに時間がかかりすぎたため、取り消しました")
    this.name = "MergeTimedOutError"
  }
}
