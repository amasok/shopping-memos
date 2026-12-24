import { describe, expect, it } from "vitest"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { mergeErrorMessage } from "../mergeErrorMessage"

const trpcError = (code: string, message: string) => Object.assign(new Error(message), { data: { code } })
const online = { online: true }
const GENERIC = "データを取り込めませんでした。もう一度お試しください"

describe("mergeErrorMessage（取り込みの失敗の文言）", () => {
  it.each(Object.values(E2EE_ERRORS))("サーバーの符号 %s を出さない", (message) => {
    expect(mergeErrorMessage(trpcError("CONFLICT", message), online)).toBe(GENERIC)
  })

  it("通信のエラー・入力の検証の詳細・Error でない値も、決まった文言にする", () => {
    for (const error of [new TypeError("Failed to fetch"), trpcError("BAD_REQUEST", '[{"path":["data"]}]'), "boom", null, undefined]) {
      expect(mergeErrorMessage(error, online)).toBe(GENERIC)
    }
  })

  it("オフラインなら、そうと分かる文言にする", () => {
    expect(mergeErrorMessage(new TypeError("Failed to fetch"), { online: false })).toBe(
      "オフラインのためデータを取り込めませんでした。通信できるところでもう一度お試しください"
    )
  })

  it("利用者ができることが違う失敗は、それぞれの文言にする", () => {
    expect(mergeErrorMessage(trpcError("PRECONDITION_FAILED", "CLIENT_TOO_OLD"), online)).toBe(
      "アプリが古いため取り込めませんでした。アプリを更新してからもう一度お試しください"
    )
    expect(mergeErrorMessage(trpcError("SERVICE_UNAVAILABLE", "MERGE_TIMED_OUT"), online)).toBe(
      "時間がかかりすぎたため、データの取り込みを途中で止めました。データはこの端末に残っています。もう一度お試しください"
    )
    expect(mergeErrorMessage(trpcError("TOO_MANY_REQUESTS", "x"), online)).toBe("リクエストが多すぎます。しばらくしてからお試しください")
    expect(mergeErrorMessage(trpcError("UNAUTHORIZED", "x"), online)).toBe(
      "ログインの状態が変わったため取り込めませんでした。アプリを開き直してください"
    )
  })
})
