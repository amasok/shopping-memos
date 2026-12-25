"use client"

import type { ReactNode } from "react"
import { SerwistProvider } from "@serwist/turbopack/react"
import { SWUpdateManager } from "./SWUpdateManager"
import { SWKillSwitch } from "./SWKillSwitch"
import { isSwEnabled } from "@/lib/sw/kill-switch"

export function AppServiceWorker({ children }: { children: ReactNode }) {
  if (!isSwEnabled()) {
    return (
      <>
        {children}
        <SWKillSwitch />
      </>
    )
  }
  return (
    <SerwistProvider
      swUrl="/serwist/sw.js"
      // 開発環境ではキャッシュしない
      disable={process.env.NODE_ENV === "development"}
      // 既定の module だと、ブラウザが Cookie を付けずに読むので、Vercel の保護がある Preview では転送されて登録できない（#376）
      options={{ scope: "/", updateViaCache: "none", type: "classic" }}
    >
      {children}
      <SWUpdateManager />
    </SerwistProvider>
  )
}
