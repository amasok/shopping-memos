/**
 * Preview のデプロイを本番と見分けるための値（#366）。
 * NEXT_PUBLIC_APP_ENV は next.config.ts がビルド時に埋め込むので、process.env.NEXT_PUBLIC_APP_ENV をそのまま書く
 */
export function isPreviewDeploy(value: string | undefined = process.env.NEXT_PUBLIC_APP_ENV): boolean {
  return value === "preview"
}

export interface AppBranding {
  name: string
  icon192: string
  icon512: string
  appleIcon: string
  /** タブのアイコン */
  favicon: string
}

const PRODUCTION: AppBranding = {
  name: "買い物メモ",
  icon192: "/icons/icon-192x192.png",
  icon512: "/icons/icon-512x512.png",
  appleIcon: "/apple-touch-icon.png",
  favicon: "/favicon.ico",
}

const PREVIEW: AppBranding = {
  name: "買い物メモ DEV",
  icon192: "/icons/preview/icon-192x192.png",
  icon512: "/icons/preview/icon-512x512.png",
  appleIcon: "/icons/preview/apple-touch-icon.png",
  favicon: "/icons/preview/favicon-32x32.png",
}

export function getAppBranding(): AppBranding {
  return isPreviewDeploy() ? PREVIEW : PRODUCTION
}

/**
 * 設定の画面に出す版。本番はリリースのタグ (v1.5.0 など)、タグのない Preview はコミットの先頭。
 * どちらも next.config.ts がビルド時に埋め込む
 */
export function appVersionLabel(
  tag: string | undefined = process.env.NEXT_PUBLIC_RELEASE_TAG,
  commit: string | undefined = process.env.NEXT_PUBLIC_APP_VERSION
): string {
  if (tag) return tag
  return commit && commit !== "dev" ? commit.slice(0, 7) : "開発版"
}
