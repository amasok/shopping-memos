"use client"

import { useEffect } from "react"
import { useRouter } from "next/navigation"
import { ChangeEmailForm } from "@/components/features/account/ChangeEmailForm"
import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { LoadingPage, PageContainer } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"

/** ログイン用のメールアドレスの変更（#462）。ログインしていなければ、設定画面に戻す */
export default function ChangeEmailPage() {
  const { user, isLoading } = useAuth()
  const router = useRouter()
  const isGuest = !isLoading && !user
  useEffect(() => {
    if (isGuest) router.replace("/settings")
  }, [isGuest, router])

  return (
    <AppLayout showBottomNav={false}>
      <Header title="メールアドレスの変更" showBackButton backHref="/settings" />
      <PageContainer data-testid="change-email-page">
        {user ? <ChangeEmailForm key={user.id} userId={user.id} currentEmail={user.email} /> : <LoadingPage />}
      </PageContainer>
    </AppLayout>
  )
}
