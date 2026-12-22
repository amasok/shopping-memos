"use client"

import { useState } from "react"
import { PasskeyPrompt } from "@/components/auth/PasskeyPrompt"
import { EncryptionGate } from "./EncryptionGate"

/**
 * ログインの後の案内を、重ねずに順に出す。
 * パスキーの登録を先に勧めるのは、登録したパスキーで暗号化の鍵を開けるようにできるため（#299）
 */
export function PostLoginPrompts() {
  const [passkeySettled, setPasskeySettled] = useState(false)
  return (
    <>
      <PasskeyPrompt onSettledChange={setPasskeySettled} />
      <EncryptionGate canStart={passkeySettled} />
    </>
  )
}
