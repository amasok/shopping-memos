import { describe, it, expect } from "vitest"
import { planFinishShopping } from "../finishShopping"
import { ListStatus } from "../../value-objects/ListStatus"

const AT = new Date("2026-01-02T00:00:00.000Z")
const entry = (id: string, checked: boolean) => ({ id, checked })

describe("planFinishShopping", () => {
  it("進行中でないリストは not_in_progress", () => {
    expect(planFinishShopping({ status: ListStatus.COMPLETED, entries: [entry("a", true)], at: AT })).toEqual({
      ok: false,
      reason: "not_in_progress",
    })
  })

  it("未チェックの商品を外す。計画に商品の名前は入らない（#299）", () => {
    const plan = planFinishShopping({
      status: ListStatus.IN_PROGRESS,
      entries: [entry("milk", true), entry("egg", false), entry("bread", true)],
      at: AT,
    })
    expect(plan).toMatchObject({ ok: true, removeEntryIds: ["egg"] })
    expect(Object.keys(plan).sort()).toEqual(["listState", "ok", "removeEntryIds"])
  })

  it("全部チェック済みなら外す商品は 0 件", () => {
    const plan = planFinishShopping({
      status: ListStatus.IN_PROGRESS,
      entries: [entry("a", true), entry("b", true)],
      at: AT,
    })
    expect(plan).toMatchObject({ ok: true, removeEntryIds: [] })
  })

  it("チェック 0 件なら no_checked_items（179b「チェック 0 件の完了」）", () => {
    const plan = planFinishShopping({
      status: ListStatus.IN_PROGRESS,
      entries: [entry("a", false), entry("b", false)],
      at: AT,
    })
    expect(plan).toEqual({ ok: false, reason: "no_checked_items" })
  })

  it("商品が 0 件のリストも no_checked_items", () => {
    expect(planFinishShopping({ status: ListStatus.IN_PROGRESS, entries: [], at: AT })).toEqual({
      ok: false,
      reason: "no_checked_items",
    })
  })

  it("完了済みでチェック 0 件なら not_in_progress を先に返す", () => {
    expect(planFinishShopping({ status: ListStatus.COMPLETED, entries: [], at: AT })).toEqual({
      ok: false,
      reason: "not_in_progress",
    })
  })

  it("リストの状態は完了になり、完了日時と購入日時に時刻、場所に指定した値が入る", () => {
    const plan = planFinishShopping({
      status: ListStatus.IN_PROGRESS,
      entries: [entry("a", true)],
      at: AT,
      location: "スーパー",
    })
    expect(plan).toMatchObject({
      ok: true,
      listState: { status: ListStatus.COMPLETED, completedAt: AT, purchasedAt: AT, location: "スーパー" },
    })
  })

  it("場所を指定しなければ null", () => {
    const plan = planFinishShopping({ status: ListStatus.IN_PROGRESS, entries: [entry("a", true)], at: AT })
    expect(plan).toMatchObject({ ok: true, listState: { location: null } })
  })
})
