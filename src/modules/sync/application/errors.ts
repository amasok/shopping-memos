/** カーソルの不正（形が壊れている・改ざん）。tRPC の error-format で BAD_REQUEST にする */
export class InvalidCursorError extends Error {
  constructor() {
    super("カーソルが不正です")
    this.name = "InvalidCursorError"
  }
}
