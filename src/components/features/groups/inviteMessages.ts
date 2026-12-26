import { E2EE_MESSAGES } from "@/components/features/e2ee/messages"
import { serverErrorCode } from "@/lib/trpcError"
import { IdentityNotReadyError } from "@/modules/e2ee/application/client/groupInvites"
import { QrUnusableError } from "@/modules/e2ee/application/client/groupQr"
import { GroupKeyWaitingError } from "@/modules/e2ee/application/client/groupKeyring"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { GroupInviteMailResult } from "@/shared/schemas/groupInvites"

/** 招待・申し込み・承認・QR コードの画面の文（#300。design-invite.md） */

const BY_CODE: Record<string, string> = {
  TOO_MANY_REQUESTS: E2EE_MESSAGES.rateLimited,
  [E2EE_ERRORS.groupAlreadyMember]:
    "すでにメンバーです。商品を読めないと言われたら、相手にグループの画面で「鍵を渡してもらう」を押してもらってください",
  [E2EE_ERRORS.groupInviteLimit]: "招待は 20 件までです。使わない招待を取り消してください",
  [E2EE_ERRORS.groupInviteInvalid]: "この招待は使えなくなりました",
  [E2EE_ERRORS.groupRequestNotFound]: "この申し込みはなくなりました",
  [E2EE_ERRORS.groupNotOwner]: "オーナーだけができます",
  [E2EE_ERRORS.groupNotMember]: "このグループのメンバーではありません",
  [E2EE_ERRORS.groupKeyOutdated]: "鍵を入れ替えています。少し待ってから、もう一度お試しください",
  [E2EE_ERRORS.groupQrInvalid]: new QrUnusableError().message,
  [E2EE_ERRORS.identityMissing]: new IdentityNotReadyError().message,
  [E2EE_ERRORS.identityProofInvalid]: new IdentityNotReadyError().message,
  [E2EE_ERRORS.identityChanged]: "相手の確認番号が変わりました。もう一度確かめてください",
  [E2EE_ERRORS.groupNotMigrated]: "グループの暗号化が終わってから、もう一度お試しください",
  [E2EE_ERRORS.groupAgentsOff]: "この設定はオフになっています",
  [E2EE_ERRORS.agentsServerOff]: "今は、外部のエージェントを使えません",
}

/** 画面に出す文。知らないエラーの中身は出さない */
export function inviteErrorMessage(error: unknown): string {
  if (
    error instanceof IdentityNotReadyError ||
    error instanceof GroupKeyWaitingError ||
    error instanceof QrUnusableError
  ) {
    return error.message
  }
  return BY_CODE[serverErrorCode(error) ?? ""] ?? E2EE_MESSAGES.network
}

/** 自分が申し込む・参加するときの文。自分の公開鍵が替わっていたら、相手ではなく自分の準備を求める */
export function joinErrorMessage(error: unknown): string {
  switch (serverErrorCode(error)) {
    case E2EE_ERRORS.identityChanged:
      return new IdentityNotReadyError().message
    case E2EE_ERRORS.groupAlreadyMember:
      return "すでにメンバーです。商品を読めないときは、グループの画面で「鍵を渡してもらう」を押してください"
    default:
      return inviteErrorMessage(error)
  }
}

export const MAIL_RESULT: Record<GroupInviteMailResult, string> = {
  sent: "招待のメールを送りました",
  unavailable: "今はメールを送れません。招待は届いているので、アプリを開いてもらってください",
  failed: "送れませんでした",
}
