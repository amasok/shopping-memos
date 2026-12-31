"use client"

import { RenderErrorScreen } from "@/components/layouts/RenderErrorScreen"

/** 画面の描画に失敗したとき（#46）。レイアウトの中に出る */
export default function ErrorPage() {
  return <RenderErrorScreen />
}
