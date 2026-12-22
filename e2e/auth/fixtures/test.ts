import { test as base, type Browser } from "@playwright/test"
import { autoUnlock } from "./e2ee-helpers"

export { expect } from "@playwright/test"

/**
 * ログイン中の画面のテスト用の test。どのコンテキスト（page も、browser.newContext で作ったものも）でも、
 * 暗号化の鍵の準備と解除（#299）を自動で済ませる。鍵の画面そのものを確かめるテストは @playwright/test を使う
 */
export const test = base.extend<object, { browser: Browser }>({
  browser: [
    async ({ browser }, use) => {
      const newContext = browser.newContext.bind(browser)
      browser.newContext = async (options) => {
        const context = await newContext(options)
        await autoUnlock(context)
        return context
      }
      await use(browser)
      browser.newContext = newContext
    },
    { scope: "worker" },
  ],
})
