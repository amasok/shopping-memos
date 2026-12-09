import { describe, expect, it } from "vitest"
import { failureMessage } from "../failureMessage"

describe("failureMessage", () => {
  it("オンラインで失敗したときは、もう一度試すよう案内する", () => {
    expect(failureMessage("保存できませんでした", { online: true })).toBe(
      "保存できませんでした。もう一度お試しください",
    )
  })

  it("オフラインで失敗したときは、オフラインのためと通信できるところを案内する", () => {
    expect(failureMessage("保存できませんでした", { online: false })).toBe(
      "オフラインのため保存できませんでした。通信できるところでもう一度お試しください",
    )
  })

  it("動詞の形が違う句もそのまま使う", () => {
    expect(failureMessage("リストに戻せませんでした", { online: false })).toBe(
      "オフラインのためリストに戻せませんでした。通信できるところでもう一度お試しください",
    )
  })

  it("オフラインでリストへの追加に失敗したらオフラインの文言を出す（#293。選ぶモードのリストへの追加が渡す句）", () => {
    expect(failureMessage("リストに追加できませんでした", { online: false })).toBe(
      "オフラインのためリストに追加できませんでした。通信できるところでもう一度お試しください",
    )
  })
})
