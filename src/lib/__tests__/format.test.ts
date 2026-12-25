import { describe, it, expect } from "vitest"
import { setDeviceTimeZone } from "@/test/timeZone"
import {
  formatJstDate,
  formatJstDateTime,
  formatJstMonthDay,
  formatJstMonthDayTime,
  formatJstShortDateTime,
  formatQuantity,
  withQuantity,
} from "../format"

describe("日本時間の日時 (#388)", () => {
  const formats = (value: Date | string) => [
    formatJstDateTime(value),
    formatJstMonthDayTime(value),
    formatJstMonthDay(value),
    formatJstShortDateTime(value),
    formatJstDate(value),
  ]

  it.each([
    ["America/Los_Angeles", 7],
    ["UTC", 15],
    ["Asia/Tokyo", 0],
    ["Pacific/Kiritimati", 5],
  ])("端末の時刻帯が %s でも、日本の 0 時で日付（年）が変わる", (timeZone, deviceHour) => {
    setDeviceTimeZone(timeZone)
    const midnight = new Date("2026-12-31T15:00:00Z")
    // 端末の時刻帯が本当に変わっていること
    expect(midnight.getHours()).toBe(deviceHour)
    expect(formats(new Date(midnight.getTime() - 1))).toEqual([
      "2026年12月31日 23:59",
      "12月31日 23:59",
      "12月31日",
      "12/31 23:59",
      "2026/12/31",
    ])
    expect(formats(midnight)).toEqual(["2027年1月1日 00:00", "1月1日 0:00", "1月1日", "1/1 00:00", "2027/01/01"])
  })

  it("サーバーから届いた文字列の日時も受け取る", () => {
    expect(formatJstDateTime("2026-12-09T01:05:00.000Z")).toBe("2026年12月9日 10:05")
  })
})

describe("数量の表示 (#264)", () => {
  it("formatQuantity は乗算記号（U+00D7）で数量を出す", () => {
    expect(formatQuantity(2)).toBe("×2")
    expect(formatQuantity(2).codePointAt(0)).toBe(0xd7)
    expect(formatQuantity(12)).toBe("×12")
    expect(formatQuantity(3)).not.toContain("x")
  })

  it("withQuantity は数量 1 なら名前だけを返す", () => {
    expect(withQuantity("卵", 1)).toBe("卵")
  })

  it("withQuantity は数量 2 以上なら名前の後ろに ×数量 を付ける", () => {
    expect(withQuantity("牛乳", 2)).toBe("牛乳 ×2")
  })
})
