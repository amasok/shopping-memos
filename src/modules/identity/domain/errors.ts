import type { AccountDeletionErrorCode } from "@/shared/schemas/accountDeletion"
import type { E2eeWriteRejection } from "@/shared/schemas/e2ee"
import type { EmailChangeErrorCode } from "@/shared/schemas/emailChange"

/** ログイン用のメールアドレスを変えられない（#462）。code だけを画面に返す。アドレスは含めない */
export class EmailChangeError extends Error {
  constructor(readonly code: EmailChangeErrorCode) {
    super(code)
    this.name = "EmailChangeError"
  }
}

/** 退会の申し込みの内容の誤り。code だけを画面に返す（#360） */
export class AccountDeletionRequestError extends Error {
  constructor(readonly code: AccountDeletionErrorCode) {
    super(code)
    this.name = "AccountDeletionRequestError"
  }
}

/** グループの状態に合わない値の名前を断る（#300。同期の行と同じ規則）。値は含めない */
export class GroupNameRejectedError extends Error {
  constructor(readonly reason: E2eeWriteRejection) {
    super(reason)
    this.name = "GroupNameRejectedError"
  }
}

/** オーナーをグループから外そうとした（確かめた後に、前のオーナーの退会で引き継いだときも。#360） */
export class GroupOwnerRemovalError extends Error {
  constructor() {
    super("オーナーは削除できません。グループを削除してください。")
    this.name = "GroupOwnerRemovalError"
  }
}
