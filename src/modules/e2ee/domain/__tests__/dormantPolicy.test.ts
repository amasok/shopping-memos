// @vitest-environment node
import { describe, expect, it } from "vitest"
import { DAY_MS, dormantSchedule, type DormantUse } from "../dormantPolicy"

/** 期限で消す日と、その前の知らせの規則（#299 の段階 6） */
const START = new Date("2026-01-01T00:00:00+09:00")
const CONFIG = { days: 180, startsAt: START }
const USED = new Date("2026-02-01T00:00:00Z")
const day = (n: number) => new Date(USED.getTime() + n * DAY_MS)
const before = (date: Date) => new Date(date.getTime() - 1)

const at = (now: Date, use: Partial<DormantUse> = {}) =>
  dormantSchedule({ lastUsedAt: USED, rowsChangedAt: START, notices: {}, ...use }, CONFIG, now)

describe("期限と知らせの規則", () => {
  it("30 日前・7 日前に知らせ、期限の日に消せる", () => {
    expect(at(before(day(150))).dueNotice).toBeNull()
    expect(at(day(150))).toMatchObject({ dueNotice: "30d", deadline: day(180), purgeAfter: day(180), canPurge: false })

    const first = { "30d": day(150) }
    expect(at(day(150), { notices: first }).dueNotice).toBeNull()
    expect(at(before(day(173)), { notices: first }).dueNotice).toBeNull()
    expect(at(day(173), { notices: first })).toMatchObject({ dueNotice: "7d", purgeAfter: day(180), canPurge: false })

    const both = { ...first, "7d": day(173) }
    expect(at(before(day(180)), { notices: both })).toMatchObject({ dueNotice: null, canPurge: false })
    expect(at(day(180), { notices: both })).toMatchObject({ dueNotice: null, canPurge: true })
  })

  it("知らせが遅れたら、消す日も遅れる（30 日前の知らせから 30 日、7 日前の知らせから 7 日）", () => {
    expect(at(day(175))).toMatchObject({ dueNotice: "30d", purgeAfter: day(205) })
    const first = { "30d": day(175) }
    expect(at(day(197), { notices: first }).dueNotice).toBeNull()
    expect(at(day(300), { notices: first })).toMatchObject({ dueNotice: "7d", purgeAfter: day(307), canPurge: false })
    const both = { ...first, "7d": day(300) }
    expect(at(before(day(307)), { notices: both }).canPurge).toBe(false)
    expect(at(day(307), { notices: both }).canPurge).toBe(true)
  })

  it("DORMANT_PURGE_START より前からは数えない", () => {
    const lastUsedAt = new Date("2020-01-01T00:00:00Z")
    expect(at(START, { lastUsedAt }).deadline).toEqual(new Date(START.getTime() + 180 * DAY_MS))
  })

  it.each([
    ["知らせの後に使った", { lastUsedAt: day(1) }],
    ["知らせと同じ時刻に使った", { lastUsedAt: day(0) }],
    ["知らせの後に、消す行が増えたか変わった", { rowsChangedAt: day(1) }],
  ])("%s なら、前の知らせを数えず、30 日前からやり直す", (_label, use) => {
    const notices = { "30d": day(0), "7d": day(0.5) }
    const schedule = at(day(400), { ...use, notices })
    expect(schedule).toMatchObject({ dueNotice: "30d", canPurge: false, notified: { "30d": false, "7d": false } })
    expect(schedule.purgeAfter).toEqual(day(430))
  })

  it("30 日前の知らせより古い 7 日前の知らせは数えない", () => {
    const schedule = at(day(400), { notices: { "7d": day(100), "30d": day(150) } })
    expect(schedule).toMatchObject({ dueNotice: "7d", canPurge: false, notified: { "30d": true, "7d": false } })
    expect(at(day(400), { notices: { "7d": day(173) } }).canPurge).toBe(false)
  })

  it("メールに書く日は、その知らせを送った後に消せる日と同じ", () => {
    for (const now of [day(150), day(179.5), day(250)]) {
      const first = at(now)
      const afterFirst = { "30d": now }
      const second = at(new Date(first.purgeAfter.getTime() - 7 * DAY_MS), { notices: afterFirst })
      expect(second).toMatchObject({ dueNotice: "7d", purgeAfter: first.purgeAfter })
    }
  })
})
