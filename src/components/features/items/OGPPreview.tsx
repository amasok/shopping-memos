"use client"

import { useQuery } from "@tanstack/react-query"
import { Link as LinkIcon } from "lucide-react"
import { useOgpPreviewEnabled } from "@/hooks/useOgpPreviewEnabled"
import { cn } from "@/lib/utils"

interface OGPData {
  url: string
  title?: string
  description?: string
  image?: string
  siteName?: string
}

interface OGPPreviewProps {
  url: string
  checked?: boolean
  /**
   * 取得できなかったときの表示（#140）。理由（Amazon・タイムアウト・403 など）では分けない。
   * - "none": 何も出さない（ホーム・買い物リスト。本文に URL リンクがある）
   * - "link": ドメインと URL だけのカードを出す（ItemForm。メモが textarea でリンクにならない）
   */
  fallback?: "none" | "link"
}

/**
 * 表示してよい画像の URL か（#73-4）。サーバーも https 以外を捨てるが、
 * 古いサーバーの応答やキャッシュに http の画像が残っていても、混在コンテンツとして読み込まない
 */
export function isDisplayableImageUrl(value: string | undefined): value is string {
  if (!value) return false
  try {
    return new URL(value).protocol === "https:"
  } catch {
    return false
  }
}

async function fetchOGP(url: string): Promise<OGPData> {
  const res = await fetch(`/api/ogp?url=${encodeURIComponent(url)}`)
  if (!res.ok) throw new Error("OGP fetch failed")
  return res.json()
}

function OGPSkeleton() {
  return (
    <div className="mt-2 flex gap-3 rounded-lg border border-gray-200 bg-gray-50 p-3 animate-pulse">
      <div className="h-16 w-16 shrink-0 rounded bg-gray-200" />
      <div className="flex-1 space-y-2 py-1">
        <div className="h-3 w-3/4 rounded bg-gray-200" />
        <div className="h-3 w-full rounded bg-gray-200" />
        <div className="h-3 w-1/3 rounded bg-gray-200" />
      </div>
    </div>
  )
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

function OGPLinkFallback({ url, checked }: { url: string; checked: boolean }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      data-testid="ogp-link-fallback"
      className={cn(
        "mt-2 flex items-center gap-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2",
        "transition-colors hover:bg-gray-100",
        checked && "opacity-50"
      )}
    >
      <LinkIcon className="h-4 w-4 shrink-0 text-gray-400" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className={cn("truncate text-sm font-semibold text-gray-900", checked && "line-through text-gray-500")}>
          {hostnameOf(url)}
        </p>
        <p className={cn("truncate text-xs text-gray-400", checked && "line-through")}>{url}</p>
      </div>
    </a>
  )
}

export function OGPPreview({ url, checked = false, fallback = "none" }: OGPPreviewProps) {
  // 設定で切っているときは、URL をサーバーに送らない（#299）
  const enabled = useOgpPreviewEnabled()
  const { data, isLoading, isError } = useQuery({
    queryKey: ["ogp", url],
    queryFn: () => fetchOGP(url),
    staleTime: 1000 * 60,
    retry: 0,
    enabled,
  })

  if (isLoading) return <OGPSkeleton />
  if (!enabled || isError || !data) {
    return fallback === "link" ? <OGPLinkFallback url={url} checked={checked} /> : null
  }

  const hostname = hostnameOf(url)

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      data-testid="ogp-preview"
      className={cn(
        "mt-2 flex gap-3 rounded-lg border border-gray-200 bg-gray-50 p-3",
        "transition-colors hover:bg-gray-100",
        "block",
        checked && "opacity-50"
      )}
    >
      {isDisplayableImageUrl(data.image) && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={data.image}
          alt={data.title ?? ""}
          className={cn(
            "h-16 w-16 shrink-0 rounded object-cover",
            checked && "grayscale"
          )}
          onError={(e) => {
            e.currentTarget.style.display = "none"
          }}
        />
      )}
      <div className="min-w-0 flex-1">
        {data.title && (
          <p
            className={cn(
              "text-sm font-semibold text-gray-900 line-clamp-1",
              checked && "line-through text-gray-500"
            )}
          >
            {data.title}
          </p>
        )}
        {data.description && (
          <p
            className={cn(
              "mt-0.5 text-xs text-gray-500 line-clamp-2",
              checked && "line-through"
            )}
          >
            {data.description}
          </p>
        )}
        <p className={cn("mt-1 text-xs text-gray-400", checked && "line-through")}>
          {data.siteName ? `${data.siteName} - ${hostname}` : hostname}
        </p>
      </div>
    </a>
  )
}
