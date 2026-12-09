"use client"

import { AuthProvider } from "@/contexts/AuthContext"
import { GroupProvider } from "@/contexts/GroupContext"
import { DataMergeProvider } from "@/contexts/DataMergeContext"
import { SyncProvider } from "@/contexts/SyncContext"
import { ThemeProvider } from "@/contexts/ThemeContext"
import { ToastProvider } from "@/contexts/ToastContext"
import { DBProvider } from "@/lib/db/provider"
import { TRPCProvider } from "@/infrastructure/trpc/provider"
import { DataMergeStatus } from "@/components/features/sync/DataMergeStatus"
import { SessionRecovery } from "@/components/features/sync/SessionRecovery"
import { OnboardingGate } from "@/components/auth/OnboardingGate"
import { PasskeyPrompt } from "@/components/auth/PasskeyPrompt"
import { type ReactNode } from "react"

export function Providers({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider>
      <TRPCProvider>
        <AuthProvider>
          <DataMergeProvider>
            <SyncProvider>
              <SessionRecovery />
              <GroupProvider>
                <DBProvider>
                  <ToastProvider>
                    {children}
                    <DataMergeStatus />
                    <OnboardingGate />
                    <PasskeyPrompt />
                  </ToastProvider>
                </DBProvider>
              </GroupProvider>
            </SyncProvider>
          </DataMergeProvider>
        </AuthProvider>
      </TRPCProvider>
    </ThemeProvider>
  )
}
