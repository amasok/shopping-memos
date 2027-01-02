import type { NextConfig } from "next"
import { withSerwist } from "@serwist/turbopack"
import { getPageExtensions } from "./src/lib/e2e/guard"
import { readReleaseTag } from "./src/infrastructure/env/releaseVersion"
import { buildSecurityHeaders } from "./src/lib/security/headers"

const noStore = [{ key: "Cache-Control", value: "private, no-store" }]

const nextConfig: NextConfig = {
  // next dev が AI エージェントを検出したときに、AGENTS.md へ Next.js のルールのブロックを自動で書き足す動作を止める。
  // AGENTS.md はエージェントが毎回読むので、ブロックが入るとトークン消費が増える（#122）
  agentRules: false,
  // E2E 専用ルート（route.e2e.ts）は E2E_BUILD=true のビルドにだけ含める（#70）
  pageExtensions: getPageExtensions(),
  env: {
    // E2E 専用の機能（OTP を手元に持つ TestMailbox など）の有無をビルド時に固定する。E2E_BUILD=true 以外のビルドでは常に無効（#70・#61）
    E2E_BUILD: process.env.E2E_BUILD === "true" ? "true" : "false",
    // 強制更新（MIN_CLIENT_RELEASE）のリリース番号。新しいデプロイほど必ず大きい
    NEXT_PUBLIC_BUILD_TIME: String(Date.now()),
    NEXT_PUBLIC_APP_VERSION: process.env.VERCEL_GIT_COMMIT_SHA ?? "dev",
    // 設定の画面に出す版。本番のビルドのときだけ、コミットに付いたタグ（v1.5.0 など）が入る
    NEXT_PUBLIC_RELEASE_TAG: readReleaseTag(process.env),
    // Preview のデプロイかどうかをビルド時に固定する。アイコン・名前・札の使い分けに使う（#366。src/lib/appEnv.ts）
    NEXT_PUBLIC_APP_ENV: process.env.VERCEL_ENV === "preview" ? "preview" : "",
  },
  async headers() {
    return [
      // セキュリティヘッダ（#71）。全ルートに付ける
      {
        source: "/:path*",
        headers: buildSecurityHeaders({ isDev: process.env.NODE_ENV === "development" }),
      },
      {
        source: "/serwist/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "no-cache, no-store, must-revalidate",
          },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
      { source: "/api/trpc/:path*", headers: noStore },
      { source: "/api/auth/:path*", headers: noStore },
    ]
  },
}

export default withSerwist(nextConfig)
