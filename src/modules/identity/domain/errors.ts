import type { E2eeWriteRejection } from "@/shared/schemas/e2ee"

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
