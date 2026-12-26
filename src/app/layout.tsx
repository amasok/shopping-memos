import type { Metadata, Viewport } from "next"
import { Geist, Geist_Mono } from "next/font/google"
import "./globals.css"
import { Providers } from "./providers"
import { PreviewBadge } from "@/components/layouts/PreviewBadge"
import { AppServiceWorker } from "@/components/pwa/AppServiceWorker"
import { dormantPurgeConfig } from "@/infrastructure/env/switches"
import { getAppBranding } from "@/lib/appEnv"

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
})

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
})

const branding = getAppBranding()

export const metadata: Metadata = {
  title: branding.name,
  description: "家族で共有できる買い物メモアプリ",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: branding.name,
  },
  // favicon.ico は src/app/ に置くと Preview でも必ず先頭に出るので、public/ に置いてここで指す（#366）
  icons: {
    icon: branding.favicon,
    apple: branding.appleIcon,
  },
  // Next 16 の appleWebApp.capable は mobile-web-app-capable しか出さない。
  // iOS が apple-mobile-web-app-status-bar-style を読むよう、こちらも出す（#295）
  other: {
    "apple-mobile-web-app-capable": "yes",
  },
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  // ステータスバーの裏まで描く（#295）。themeColor は ThemeProvider が meta で描く
  viewportFit: "cover",
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="ja">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        {/* ステータスバーの裏をテーマの色で塗る帯（#295）。ボトムシート（z-50）より前、トースト（z-[60]）より後ろ */}
        <div
          data-testid="status-bar-backdrop"
          aria-hidden="true"
          className="pointer-events-none fixed inset-x-0 top-0 z-[55] h-[env(safe-area-inset-top)] bg-[var(--theme-bar)]"
        />
        <PreviewBadge />
        <AppServiceWorker>
          {/* 静的なページではビルドのときの値になる（変えたら再デプロイする） */}
          <Providers dormantDays={dormantPurgeConfig()?.days ?? null}>{children}</Providers>
        </AppServiceWorker>
      </body>
    </html>
  )
}
