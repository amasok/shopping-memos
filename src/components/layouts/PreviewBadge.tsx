import { isPreviewDeploy } from "@/lib/appEnv"

/**
 * Preview のデプロイだけに出す「DEV」の札（#366）。
 * 重ねて出すので配置は変わらず、pointer-events-none なので下のボタンもそのまま押せる
 */
export function PreviewBadge() {
  if (!isPreviewDeploy()) return null
  return (
    <div
      data-testid="preview-badge"
      className="pointer-events-none fixed left-1/2 top-[env(safe-area-inset-top)] z-[110] -translate-x-1/2 rounded-b-md bg-violet-600 px-2 text-[10px] font-bold leading-[14px] text-white"
    >
      DEV
    </div>
  )
}
