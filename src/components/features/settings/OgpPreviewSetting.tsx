"use client"

import { setOgpPreviewEnabled, useOgpPreviewEnabled } from "@/hooks/useOgpPreviewEnabled"

/** 設定画面の「URL のプレビューを表示する」（#299。端末ごと。ゲストも使う） */
export function OgpPreviewSetting() {
  const enabled = useOgpPreviewEnabled()
  return (
    <div className="rounded-xl bg-card p-4 shadow-sm">
      <label className="flex min-h-11 cursor-pointer items-center justify-between gap-4">
        <span className="font-semibold text-gray-900">URL のプレビューを表示する</span>
        <input
          type="checkbox"
          role="switch"
          className="h-6 w-6 shrink-0"
          style={{ accentColor: "var(--theme-primary)" }}
          checked={enabled}
          onChange={(e) => setOgpPreviewEnabled(e.target.checked)}
          aria-describedby="ogp-preview-description"
          data-testid="ogp-preview-toggle"
        />
      </label>
      <p id="ogp-preview-description" className="mt-1 text-sm leading-relaxed text-gray-600">
        メモに書いた URL のページの題名や画像を表示します。表示すると、その URL はサーバーに送られます（記録はしません）。この設定は、この端末だけのものです。
      </p>
    </div>
  )
}
