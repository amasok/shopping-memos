"use client"

import { useSyncExternalStore } from "react"
import { ProblemScreen } from "./ProblemScreen"

const subscribeNothing = () => () => {}
const isHomeNow = () => window.location.pathname === "/"
const isHomeOnServer = () => false

/**
 * 画面の描画に失敗したときの画面（#46）。error.tsx と global-error.tsx で使う。
 * エラーの中身には商品の名前などが入りうるので、受け取らない
 */
export function RenderErrorScreen() {
  // 土台ごと失敗したときは usePathname の元もないかもしれないので、URL を直に読む
  const isHome = useSyncExternalStore(subscribeNothing, isHomeNow, isHomeOnServer)
  return (
    <ProblemScreen
      title="画面を表示できませんでした"
      // 部品の描き直し（reset）では、更新で古いファイルがなくなったときに直らないことがある
      onReload={() => window.location.reload()}
      showHomeLink={!isHome}
    >
      もう一度開いても直らないときは、アプリを閉じて、開き直してください。
    </ProblemScreen>
  )
}
