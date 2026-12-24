"use client"

import { AccountDeletionProvider } from "@/contexts/AccountDeletionContext"
import { AuthProvider } from "@/contexts/AuthContext"
import { GroupProvider } from "@/contexts/GroupContext"
import { DataMergeProvider } from "@/contexts/DataMergeContext"
import { NotificationsProvider } from "@/contexts/NotificationsContext"
import { PushProvider } from "@/contexts/PushContext"
import { SyncProvider } from "@/contexts/SyncContext"
import { ThemeProvider } from "@/contexts/ThemeContext"
import { ToastProvider } from "@/contexts/ToastContext"
import { DBProvider } from "@/lib/db/provider"
import { TRPCProvider } from "@/infrastructure/trpc/provider"
import { DataMergeStatus } from "@/components/features/sync/DataMergeStatus"
import { SessionRecovery } from "@/components/features/sync/SessionRecovery"
import { OnboardingGate } from "@/components/auth/OnboardingGate"
import { PostLoginPrompts } from "@/components/features/e2ee/PostLoginPrompts"
import { type ReactNode } from "react"

export function Providers({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider>
      <TRPCProvider>
        <AuthProvider>
          <DataMergeProvider>
            {/* 同期の競合の知らせを SyncProvider から出すため、ToastProvider を外側に置く（#62 O9 の D9） */}
            <ToastProvider>
              <SyncProvider>
                <SessionRecovery />
                <GroupProvider>
                  <DBProvider>
                    <AccountDeletionProvider>
                      <NotificationsProvider>
                        <PushProvider>
                          {children}
                          <DataMergeStatus />
                          <OnboardingGate />
                          <PostLoginPrompts />
                        </PushProvider>
                      </NotificationsProvider>
                    </AccountDeletionProvider>
                  </DBProvider>
                </GroupProvider>
              </SyncProvider>
            </ToastProvider>
          </DataMergeProvider>
        </AuthProvider>
      </TRPCProvider>
    </ThemeProvider>
  )
}
