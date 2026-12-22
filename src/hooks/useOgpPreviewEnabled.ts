"use client"

import { useSyncExternalStore } from "react"

/**
 * URL のプレビューを表示するか（#299。端末ごと。既定は表示する）。
 * 切ると /api/ogp を呼ばないので、URL はサーバーに送られない
 */
export const OGP_PREVIEW_KEY = "ogp-preview"
const OFF = "off"

const listeners = new Set<() => void>()
/** 保存できない端末でも、この画面の間は選んだとおりにする */
let unsaved: boolean | null = null

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  window.addEventListener("storage", listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener("storage", listener)
  }
}

function read(): boolean {
  if (unsaved !== null) return unsaved
  try {
    return localStorage.getItem(OGP_PREVIEW_KEY) !== OFF
  } catch {
    return true
  }
}

export function setOgpPreviewEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.removeItem(OGP_PREVIEW_KEY)
    else localStorage.setItem(OGP_PREVIEW_KEY, OFF)
    unsaved = null
  } catch {
    unsaved = enabled
  }
  for (const listener of listeners) listener()
}

/** サーバーの描画と最初の描画では false（設定が分かるまで URL を送らない） */
export function useOgpPreviewEnabled(): boolean {
  return useSyncExternalStore(subscribe, read, () => false)
}
