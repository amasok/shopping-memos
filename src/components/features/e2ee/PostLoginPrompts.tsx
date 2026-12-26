"use client"

import { useState } from "react"
import { PasskeyPrompt } from "@/components/auth/PasskeyPrompt"
import { useAuth } from "@/contexts/AuthContext"
import { DormantPolicyNotice } from "./DormantPolicyNotice"
import { EncryptionGate } from "./EncryptionGate"

/**
 * ログインの後の案内を、重ねずに順に出す。
 * パスキーの登録を先に勧めるのは、登録したパスキーで暗号化の鍵を開けるようにできるため（#299）
 *
 * dormantDays は、使わない人の個人のデータを消すまでの日数。決まっていなければ null で、その案内を出さない
 */
export function PostLoginPrompts({ dormantDays = null }: { dormantDays?: number | null }) {
  const { user } = useAuth()
  const [passkeySettled, setPasskeySettled] = useState(false)
  return (
    <>
      <PasskeyPrompt onSettledChange={setPasskeySettled} />
      <EncryptionGate canStart={passkeySettled}>
        {user && dormantDays !== null && <DormantPolicyNotice key={user.id} userId={user.id} days={dormantDays} />}
      </EncryptionGate>
    </>
  )
}
