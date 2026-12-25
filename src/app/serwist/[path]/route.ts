import { createSerwistRoute } from "@serwist/turbopack"
import { APP_SHELL_URLS } from "@/lib/sw/config"

// 段階 2（SW_KILL_SWITCH=true）に加え、段階 1（NEXT_PUBLIC_SW_ENABLED=false）のビルドでも自己消去用の SW を配信する。
// 通常の SW は waiting で待つため、プリキャッシュ済みの古い HTML が返り続け、段階 1 の解除コードが届かないことがある
const killSwitch =
  process.env.SW_KILL_SWITCH === "true" ||
  process.env.NEXT_PUBLIC_SW_ENABLED === "false"
const revision =
  process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.NEXT_BUILD_ID ?? crypto.randomUUID()

export const { dynamic, dynamicParams, revalidate, generateStaticParams, GET } =
  createSerwistRoute({
    // 段階 2: SW_KILL_SWITCH=true のビルドでは、自己消去用の SW を配信する
    swSrc: killSwitch ? "src/app/sw-kill.ts" : "src/app/sw.ts",
    additionalPrecacheEntries: killSwitch
      ? []
      : APP_SHELL_URLS.map((url) => ({ url, revision })),
    useNativeEsbuild: true,
    // SW は Next.js とは別に esbuild で組み立てるので、next.config.ts の env は入らない。SW に process はなく、
    // 埋め込まないと読んだところで止まる。SW で使う環境変数を足したら、ここにも足す
    esbuildOptions: {
      define: { "process.env.NEXT_PUBLIC_APP_ENV": JSON.stringify(process.env.NEXT_PUBLIC_APP_ENV ?? "") },
    },
  })
