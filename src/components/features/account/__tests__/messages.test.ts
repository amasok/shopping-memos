import { describe, expect, it } from "vitest"
import { ACCOUNT_DELETION_ERRORS } from "@/shared/schemas/accountDeletion"
import { bannerText, deletionSummary, formatDeletionDate, groupNoticeText, requestErrorMessage } from "../messages"

/** 退会の文言（#360 の design-ui.md） */
const serverError = (message: string, code: string) => Object.assign(new Error(message), { data: { code } })

describe("退会の日付", () => {
  it("日本時間の日付で出す（世界時では前の日でも）", () => {
    expect(formatDeletionDate(new Date("2027-01-06T14:59:59Z"))).toBe("1月6日")
    expect(formatDeletionDate(new Date("2027-01-06T15:00:00Z"))).toBe("1月7日")
    expect(deletionSummary(new Date("2027-01-06T15:00:00Z"))).toContain("申し込みから 7 日後の 1月7日 以降に")
  })

  it("上の知らせは、期限を過ぎると、まもなく消えるという文に変わる", () => {
    const executeAfter = new Date("2027-01-07T03:00:00Z")
    expect(bannerText(executeAfter, executeAfter.getTime() - 1)).toBe(
      "1月7日 以降にアカウントが消えます。心当たりがなければ取り消してください。"
    )
    expect(bannerText(executeAfter, executeAfter.getTime())).toBe(
      "アカウントは、まもなく消えます。続けて使うなら、今すぐ取り消してください。"
    )
  })

  it("グループの知らせは、消える日か、読めなくなる日のどちらかを出す", () => {
    const executeAfter = new Date("2027-01-07T03:00:00Z")
    expect(groupNoticeText("deletion", executeAfter)).toBe(
      "オーナーが退会を申し込んだため、このグループは 1月7日 以降に消えます。"
    )
    expect(groupNoticeText("key-loss", executeAfter)).toContain(
      "1月7日 以降に、このグループのデータを読めなくなることがあります"
    )
  })
})

describe("申し込みを断られたときの文", () => {
  it.each([
    ["通信のエラー", new Error("Failed to fetch"), "通信できませんでした"],
    ["回数の上限", serverError("too many", "TOO_MANY_REQUESTS"), "リクエストが多すぎます。しばらくしてからお試しください"],
    [
      "選び漏れ",
      serverError(ACCOUNT_DELETION_ERRORS.choiceMissing, "PRECONDITION_FAILED"),
      "どうするかを選んでいないグループがあります",
    ],
    [
      "抜けた相手",
      serverError(ACCOUNT_DELETION_ERRORS.successorNotMember, "PRECONDITION_FAILED"),
      "選んだ人は、もうメンバーではありません。選び直してください",
    ],
  ])("%s", (_label, error, text) => {
    expect(requestErrorMessage(error)).toContain(text)
  })

  it("知らないエラーの中身（サーバーの文）は画面に出さない", () => {
    expect(requestErrorMessage(serverError("relation users does not exist", "INTERNAL_SERVER_ERROR"))).not.toContain(
      "relation"
    )
  })
})
