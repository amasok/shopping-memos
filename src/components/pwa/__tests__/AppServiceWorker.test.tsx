// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"

vi.mock("../SWUpdateManager", () => ({ SWUpdateManager: () => null }))

import { AppServiceWorker } from "../AppServiceWorker"

afterEach(() => {
  Reflect.deleteProperty(navigator, "serviceWorker")
  Reflect.deleteProperty(window, "serwist")
})

describe("AppServiceWorker", () => {
  it("Cookie 付きで読まれるよう、classic の形で登録する（#376）", async () => {
    const register = vi.fn().mockReturnValue(new Promise(() => {}))
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: Object.assign(new EventTarget(), { register, controller: null, ready: new Promise(() => {}) }),
    })

    render(<AppServiceWorker>中身</AppServiceWorker>)

    expect(screen.getByText("中身")).toBeDefined()
    await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
    expect(register).toHaveBeenCalledWith(
      "/serwist/sw.js",
      expect.objectContaining({ scope: "/", updateViaCache: "none", type: "classic" })
    )
  })
})
