import { afterEach, describe, expect, it, vi } from "vitest"
import manifest from "../manifest"

describe("manifest の色（#295）", () => {
  it("manifest の色は既定のテーマに合う", () => {
    const m = manifest()
    expect(m.theme_color).toBe("#c2410c")
    expect(m.background_color).toBe("#fef7ee")
    expect(m.display).toBe("standalone")
  })
})

describe("共有の送り先（#493。openspec の share-in）", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("POST で、文だけを受け取る", () => {
    expect(manifest().share_target).toEqual({
      action: "/share",
      method: "POST",
      enctype: "application/x-www-form-urlencoded",
      params: { text: "text" },
    })
  })

  it.each([
    ["NEXT_PUBLIC_SW_ENABLED", "false"],
    ["SW_KILL_SWITCH", "true"],
  ])("Service Worker を止めたビルド（%s=%s だけ）では、送り先にしない", (name, value) => {
    vi.stubEnv(name, value)
    expect(manifest()).not.toHaveProperty("share_target")
  })
})
