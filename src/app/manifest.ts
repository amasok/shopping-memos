import type { MetadataRoute } from "next"
import { getAppBranding } from "@/lib/appEnv"
import { SHARE_PATH } from "@/lib/routes"
import { isServiceWorkerStopped } from "@/lib/sw/kill-switch"

/**
 * ほかのアプリの「共有」の送り先（#493）。共有した文が URL に入らないよう POST にし、Service Worker が端末の中で受ける。
 * params は text だけ（件名や題名を商品にしない）
 */
const shareTarget: NonNullable<MetadataRoute.Manifest["share_target"]> = {
  action: SHARE_PATH,
  method: "POST",
  enctype: "application/x-www-form-urlencoded",
  params: { text: "text" },
}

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
    // Service Worker がないと文がサーバーに届くので、止めているビルドでは送り先にしない
    ...(isServiceWorkerStopped() ? {} : { share_target: shareTarget }),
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
