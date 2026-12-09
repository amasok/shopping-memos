import type { MetadataRoute } from "next"

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "買い物メモ",
    short_name: "買い物メモ",
    description: "家族で共有できる買い物メモアプリ",
    start_url: "/",
    display: "standalone",
    // 既定のテーマ（オレンジ）の背景とヘッダーの色（#295）
    background_color: "#fef7ee",
    theme_color: "#c2410c",
    icons: [
      {
        src: "/icons/icon-192x192.png",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/icons/icon-512x512.png",
        sizes: "512x512",
        type: "image/png",
      },
    ],
  }
}
