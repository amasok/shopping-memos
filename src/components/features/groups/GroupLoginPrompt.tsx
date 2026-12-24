"use client"

import { Button } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { LogIn, Users } from "lucide-react"

/** グループの画面を開いたゲストに出す、ログインの案内 */
export function GroupLoginPrompt() {
  const { login } = useAuth()
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center text-center">
      <div className="mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-blue-100">
        <Users className="h-10 w-10 text-blue-600" />
      </div>
      <h2 className="mb-2 text-xl font-bold text-gray-900">家族と共有しよう</h2>
      <p className="mb-6 max-w-xs text-gray-600">
        グループを作成すると、家族やパートナーと買いたいものを共有できます
      </p>
      <Button className="w-full max-w-xs" onClick={() => void login()}>
        <LogIn className="mr-2 h-5 w-5" />
        ログイン
      </Button>
      <p className="mt-4 text-sm text-gray-500">ログインするとグループ機能が使えます</p>
    </div>
  )
}
