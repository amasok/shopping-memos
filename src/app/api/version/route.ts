import { NextResponse } from "next/server"
import { minClientRelease } from "@/infrastructure/env/switches"

export const dynamic = "force-dynamic"

/**
 * ビルド時刻と、強制更新の最低リリース番号、出ているコミットを返す（SW では NetworkOnly）。
 * commit は、リリースのワークフロー（release.yml）が新しい版に切り替わったかを確かめるのに使う（#460）
 */
export function GET() {
  const buildTime = Number(process.env.NEXT_PUBLIC_BUILD_TIME ?? 0) || 0
  const commit = process.env.NEXT_PUBLIC_APP_VERSION ?? "dev"
  return NextResponse.json(
    { buildTime, minClientRelease: minClientRelease(), commit },
    { headers: { "Cache-Control": "no-store" } }
  )
}
