"use client"

import { useEffect } from "react"
import { useRouter } from "next/navigation"
import { DeleteAccountForm } from "@/components/features/account/DeleteAccountForm"
import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { LoadingPage, PageContainer } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"

/** 退会の申し込み（#360）。ログインしていなければ、設定画面に戻す */
export default function DeleteAccountPage() {
  const { user, isLoading } = useAuth()
  const router = useRouter()
  const isGuest = !isLoading && !user
  useEffect(() => {
    if (isGuest) router.replace("/settings")
  }, [isGuest, router])

  return (
    <AppLayout showBottomNav={false}>
      <Header title="退会" showBackButton backHref="/settings" />
      <PageContainer data-testid="delete-account-page">
        {user ? <DeleteAccountForm key={user.id} userId={user.id} /> : <LoadingPage />}
      </PageContainer>
    </AppLayout>
  )
}
