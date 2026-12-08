import { test as base, chromium, type LaunchOptions } from "@playwright/test"

const DISABLE_FEATURES = "--disable-features="

/**
 * Playwright が Chromium に渡す既定の引数の中から、--disable-features= の機能名を取り出す。
 * Chromium は --disable-features が複数あると最後の 1 つだけを使うので、足すときは既定の分とまとめて渡す
 */
export function mergeDisabledFeatures(defaultArgs: readonly string[], extra: readonly string[]): string {
  const current = defaultArgs
    .filter((arg) => arg.startsWith(DISABLE_FEATURES))
    .flatMap((arg) => arg.slice(DISABLE_FEATURES.length).split(","))
    .filter(Boolean)
  return DISABLE_FEATURES + [...new Set([...current, ...extra])].join(",")
}

/**
 * オフラインの E2E 用の test（#208）。Chromium の RenderDocument を無効にして起動する。
 *
 * Playwright 1.62 から RenderDocument を無効にしなくなった（microsoft/playwright#41303）。有効だと、
 * CDP のオフラインのエミュレーション（context.setOffline）の直後の遷移に、ブラウザ側から今の URL の
 * reload が同時に始まり、遷移が打ち消されることがある（route で通信を落としたときは起きない。
 * エミュレーションに限った挙動で、アプリの SW・JS は遷移を起こしていない）。1.61 までと同じ設定に戻す
 */
export const test = base.extend<object, { launchOptions: LaunchOptions }>({
  launchOptions: [
    async ({ launchOptions }, use) => {
      // 既定の引数は公開の API で取れないので、1 回起動して実際の引数を読む
      const probe = await chromium.launchServer(launchOptions)
      const defaultArgs = probe.process().spawnargs
      await probe.close()
      await use({
        ...launchOptions,
        args: [...(launchOptions.args ?? []), mergeDisabledFeatures(defaultArgs, ["RenderDocument"])],
      })
    },
    { scope: "worker" },
  ],
})

export { expect } from "@playwright/test"
