"use client"

import { RenderErrorScreen } from "@/components/layouts/RenderErrorScreen"

/** レイアウトの描画に失敗したとき（#46）。レイアウトの代わりに出るので、html と body も書く */
export default function GlobalErrorPage() {
  return (
    <html lang="ja">
      <head>
        <title>画面を表示できませんでした</title>
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
      </head>
      <body style={{ margin: 0, fontFamily: "system-ui, sans-serif" }}>
        <RenderErrorScreen />
      </body>
    </html>
  )
}
