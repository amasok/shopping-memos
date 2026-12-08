import { describe, expect, it } from "vitest"
import { mapItemTagIds, planTagMapping } from "../tagMapping"

/** catalog「選んだ商品のグループの移動」のタグのつけ替えの計算（#256） */
const source = [
  { id: "s-veg", name: "野菜" },
  { id: "s-frozen", name: "冷凍" },
  { id: "s-snack", name: "お菓子" },
]

describe("planTagMapping", () => {
  it("移動先の同じ名前のタグにつけ替える", () => {
    const plan = planTagMapping(["s-veg"], source, [{ id: "g-veg", name: "野菜" }])
    expect(plan.missingNames).toEqual([])
    expect(mapItemTagIds(["s-veg"], plan.sourceNameById, plan.targetIdByName)).toEqual({ ok: true, tagIds: ["g-veg"] })
  })

  it("移動先にないタグの名前は、何度出てきても 1 回だけ作る名前にする", () => {
    const plan = planTagMapping(["s-frozen", "s-veg", "s-frozen", "s-snack"], source, [{ id: "g-veg", name: "野菜" }])
    expect(plan.missingNames).toEqual(["冷凍", "お菓子"])
  })

  it("移動元の一覧にないタグ（消えたタグ）は数えず、つけ替えでも落とす", () => {
    const plan = planTagMapping(["gone", "s-veg"], source, [{ id: "g-veg", name: "野菜" }])
    expect(plan.missingNames).toEqual([])
    expect(mapItemTagIds(["gone", "s-veg"], plan.sourceNameById, plan.targetIdByName)).toEqual({ ok: true, tagIds: ["g-veg"] })
  })

  it("移動先に同じ名前のタグが 2 つあれば最初のものを使う", () => {
    const plan = planTagMapping(["s-veg"], source, [
      { id: "g-veg-1", name: "野菜" },
      { id: "g-veg-2", name: "野菜" },
    ])
    expect(mapItemTagIds(["s-veg"], plan.sourceNameById, plan.targetIdByName).tagIds).toEqual(["g-veg-1"])
  })
})

describe("mapItemTagIds", () => {
  it("移動先にないタグは移動先に作ってつける（作った ID を足せば決まる）", () => {
    const plan = planTagMapping(["s-frozen"], source, [])
    const targetIdByName = new Map(plan.targetIdByName).set("冷凍", "g-frozen-new")
    expect(mapItemTagIds(["s-frozen"], plan.sourceNameById, targetIdByName)).toEqual({ ok: true, tagIds: ["g-frozen-new"] })
  })

  it("移動先の ID が決まらない名前（作れなかった）があれば ok を false にする", () => {
    const plan = planTagMapping(["s-frozen", "s-veg"], source, [{ id: "g-veg", name: "野菜" }])
    expect(mapItemTagIds(["s-veg", "s-frozen"], plan.sourceNameById, plan.targetIdByName).ok).toBe(false)
  })

  it("タグのない商品はそのまま移せる", () => {
    expect(mapItemTagIds([], new Map(), new Map())).toEqual({ ok: true, tagIds: [] })
  })
})
