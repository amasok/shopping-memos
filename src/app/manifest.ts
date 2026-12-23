import type { MetadataRoute } from "next"
import { getAppBranding } from "@/lib/appEnv"

export default function manifest(): MetadataRoute.Manifest {
  // Preview のデプロイでは名前とアイコンが変わる（#366）
  const branding = getAppBranding()
  return {
    name: branding.name,
    short_name: branding.name,
    description: "家族で共有できる買い物メモアプリ",
    start_url: "/",
    display: "standalone",
    // 既定のテーマ（オレンジ）の背景とヘッダーの色（#295）
    background_color: "#fef7ee",
    theme_color: "#c2410c",
    icons: [
      {
        src: branding.icon192,
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: branding.icon512,
        sizes: "512x512",
        type: "image/png",
      },
    ],
  }
}
