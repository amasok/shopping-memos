import type { Page } from "@playwright/test"

/**
 * CSP の違反を集める（#71）
 *
 * securitypolicyviolation イベントを、ページのスクリプトより先に登録する。
 * 強制の CSP で拒否されたときも、このイベントは発火する
 */
export async function collectCspViolations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __cspViolations: string[] }
    w.__cspViolations = []
    document.addEventListener("securitypolicyviolation", (e) => {
      w.__cspViolations.push(`${e.effectiveDirective} ${e.blockedURI}`)
    })
  })
}

/** 今のページで集めた違反。ページを移ると空からやり直しになる */
export async function getCspViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [])
}
