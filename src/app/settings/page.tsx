"use client"

import { useState } from "react"
import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { Button, PageContainer } from "@/components/ui"
import { ACCOUNT_ONLINE_ONLY_HINT_ID, AccountActions } from "@/components/features/settings/AccountActions"
import { EncryptionSection } from "@/components/features/settings/EncryptionSection"
import { McpProtectionNote, McpTokenSection } from "@/components/features/settings/McpTokenSection"
import { NotificationSection } from "@/components/features/settings/NotificationSection"
import { OgpPreviewSetting } from "@/components/features/settings/OgpPreviewSetting"
import { RequestBadge } from "@/components/features/groups/RequestBadge"
import { PasskeySection } from "@/components/features/settings/PasskeySection"
import { logoutFailedMessage, useLogoutFlow, type LogoutFailure } from "@/components/features/sync/LogoutConfirmDialog"
import { useAuth } from "@/contexts/AuthContext"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"
import { useTheme, THEMES, type ThemeType } from "@/contexts/ThemeContext"
import { InstallPrompt } from "@/components/pwa/InstallPrompt"
import { appVersionLabel } from "@/lib/appEnv"
import { cn } from "@/lib/utils"
import { Check, ChevronRight, FileText, LogIn, LogOut, Palette, Shield, Tag, User, Users, UserX } from "lucide-react"
import Link from "next/link"
import { useRouter } from "next/navigation"

interface SettingItem {
  icon: React.ReactNode
  label: string
  description?: string
  href: string
}

const settingItems: SettingItem[] = [
  {
    icon: <Tag className="h-5 w-5" />,
    label: "タグ管理",
    description: "タグの追加・編集・削除",
    href: "/tags",
  },
  {
    icon: <Users className="h-5 w-5" />,
    label: "グループ管理",
    description: "家族やパートナーと共有",
    href: "/groups",
  },
]

export default function SettingsPage() {
  const { user, isLoading, login, logout } = useAuth()
  const router = useRouter()
  // ログアウトはサーバーに送る操作なので、ローカルファーストでオフラインのときは押せない（#62 O9 の D6）
  const onlineOnly = useOnlineOnly()
  const { theme, setTheme, isHydrated } = useTheme()
  const [logoutFailure, setLogoutFailure] = useState<LogoutFailure | null>(null)
  // 送っていない変更があれば件数を示して選ばせる（#62 O9 の D4）。開いたあとにオフラインになったら閉じる（D6）
  const logoutFlow = useLogoutFlow({
    title: "ログアウト",
    message: "ログアウトしますか？ログアウトすると、この端末はゲストの状態に戻ります。",
    confirmLabel: "ログアウト",
    disabled: onlineOnly.disabled,
    onLogout: (options) => logout(options),
    onError: setLogoutFailure,
  })

  const handleLogin = async () => {
    await login()
  }

  const handleLogoutClick = () => {
    setLogoutFailure(null)
    void logoutFlow.start()
  }

  const handleThemeChange = (newTheme: ThemeType) => {
    setTheme(newTheme)
  }

  return (
    <AppLayout>
      <Header title="設定" />
      <PageContainer>
        <div className="space-y-6" data-testid="settings-page">
          {/* よく開くタグとグループを一番上に置く。めったに触らないアカウント・鍵・トークンは下にまとめる */}
          <ul className="divide-y divide-gray-100 rounded-xl bg-card shadow-sm">
            {settingItems.map((item) => (
              <li key={item.href}>
                <Link
                  href={item.href}
                  data-testid={`settings-${item.href.slice(1)}-link`}
                  className={cn(
                    "flex items-center justify-between p-4",
                    "transition-colors hover:bg-gray-50"
                  )}
                >
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gray-100 text-gray-600">
                      {item.icon}
                    </div>
                    <div>
                      <p className="font-semibold text-gray-900">
                        {item.label}
                      </p>
                      {item.description && (
                        <p className="text-sm text-gray-500">
                          {item.description}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {item.href === "/groups" && <RequestBadge />}
                    <ChevronRight className="h-5 w-5 text-gray-400" />
                  </div>
                </Link>
              </li>
            ))}
          </ul>

          {/* ログイン促進 */}
          {!isLoading && !user && (
            <div
              className="rounded-xl p-4"
              style={{ backgroundColor: "var(--theme-primary-light)" }}
            >
              <div className="flex items-start gap-3">
                <div
                  className="flex h-10 w-10 items-center justify-center rounded-full"
                  style={{ backgroundColor: "var(--theme-accent-light)" }}
                >
                  <LogIn className="h-5 w-5" style={{ color: "var(--theme-primary)" }} />
                </div>
                <div className="flex-1">
                  <p className="font-semibold text-gray-900">
                    ログインして同期
                  </p>
                  <p className="mt-1 text-sm text-gray-600">
                    メールアドレスでログインすると、デバイス間でデータを同期できます
                  </p>
                  <Button className="mt-3" size="sm" data-testid="login-button" onClick={handleLogin}>
                    ログイン
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* プッシュ通知（#376。ログイン中で、この環境で使えるときだけ） */}
          {!isLoading && user && <NotificationSection />}

          {/* テーマ設定 */}
          <section>
            <h2 className="mb-3 text-sm font-semibold text-gray-500">
              テーマ
            </h2>
            <div className="rounded-xl bg-card p-4 shadow-sm">
              <div className="flex items-center gap-3 mb-4">
                <div
                  className="flex h-10 w-10 items-center justify-center rounded-full"
                  style={{ backgroundColor: "var(--theme-primary-light)" }}
                >
                  <Palette className="h-5 w-5" style={{ color: "var(--theme-primary)" }} />
                </div>
                <div>
                  <p className="font-semibold text-gray-900">カラーテーマ</p>
                  <p className="text-sm text-gray-500">アプリの配色を変更</p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                {THEMES.map((t) => {
                  // ハイドレーション後のみ選択状態を表示（SSRとの不一致を防ぐ）
                  const isSelected = isHydrated && theme === t.id
                  return (
                    <button
                      key={t.id}
                      data-testid={`theme-${t.id}`}
                      onClick={() => handleThemeChange(t.id)}
                      className={cn(
                        "relative flex items-center gap-3 rounded-xl p-3 transition-all",
                        "border-2",
                        isSelected
                          ? "border-gray-900 bg-gray-50"
                          : "border-gray-200 hover:border-gray-300"
                      )}
                    >
                      <div
                        className="h-8 w-8 rounded-full shadow-inner"
                        style={{ backgroundColor: t.color }}
                      />
                      <div className="text-left">
                        <p className="text-sm font-semibold text-gray-900">{t.name}</p>
                        <p className="text-xs text-gray-500">{t.description}</p>
                      </div>
                      {isSelected && (
                        <div
                          className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full"
                          style={{ backgroundColor: t.color }}
                        >
                          <Check className="h-3 w-3 text-white" strokeWidth={3} />
                        </div>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          </section>

          <OgpPreviewSetting />

          {/* アプリインストール */}
          <InstallPrompt />

          {/* アカウント */}
          {(isLoading || user) && <h2 className="mb-3 text-sm font-semibold text-gray-500">アカウント</h2>}
          {isLoading ? (
            <div className="rounded-xl bg-card p-4 shadow-sm">
              <div className="flex items-center justify-center py-4">
                <div
                  className="h-6 w-6 animate-spin rounded-full border-2 border-t-transparent"
                  style={{ borderColor: "var(--theme-primary)", borderTopColor: "transparent" }}
                />
              </div>
            </div>
          ) : user ? (
            <div className="rounded-xl bg-card p-4 shadow-sm">
              <div className="flex items-center gap-3">
                <div
                  className="flex h-12 w-12 items-center justify-center rounded-full"
                  style={{ backgroundColor: "var(--theme-primary-light)" }}
                  data-testid="account-icon"
                >
                  <User className="h-6 w-6" style={{ color: "var(--theme-primary)" }} />
                </div>
                <div className="flex-1">
                  <p className="font-semibold text-gray-900" data-testid="account-name">{user.name}</p>
                  <p className="text-sm text-gray-500" data-testid="account-email">{user.email}</p>
                </div>
              </div>
              {/* 表示名の変更・すべての端末からログアウト（#61 A4） */}
              <AccountActions />
              <Button
                variant="ghost"
                className="mt-2 w-full text-red-600 hover:bg-red-50 hover:text-red-700"
                data-testid="logout-button"
                disabled={onlineOnly.disabled || logoutFlow.pending}
                aria-describedby={onlineOnly.disabled ? ACCOUNT_ONLINE_ONLY_HINT_ID : undefined}
                onClick={handleLogoutClick}
              >
                <LogOut className="mr-2 h-5 w-5" />
                ログアウト
              </Button>
              {logoutFailure && (
                <p role="alert" className="mt-2 text-sm text-red-600" data-testid="logout-error">
                  {logoutFailedMessage(logoutFailure)}
                </p>
              )}
              {/* 退会の画面へ（#360）。申し込みはオンラインでしかできないので、ほかのアカウントの操作と同じく押せなくする */}
              <Button
                variant="ghost"
                className="mt-2 w-full text-red-600 hover:bg-red-50 hover:text-red-700"
                data-testid="delete-account-button"
                disabled={onlineOnly.disabled}
                aria-describedby={onlineOnly.disabled ? ACCOUNT_ONLINE_ONLY_HINT_ID : undefined}
                onClick={() => router.push("/settings/delete-account")}
              >
                <UserX className="mr-2 h-5 w-5" />
                退会する
              </Button>
            </div>
          ) : null}

          {/* パスキー（#61 A5。ログイン中で、機能が有効なときだけ） */}
          {!isLoading && user && <PasskeySection />}

          {/* 暗号化の鍵（#299。ログイン中だけ） */}
          {!isLoading && user && <EncryptionSection protectionNote={<McpProtectionNote />} />}

          {/* 外部のエージェントのトークン（#304。ログイン中で、発行できるか、トークンが残っているときだけ） */}
          {!isLoading && user && <McpTokenSection />}

          {/* アプリ情報 */}
          <section>
            <h2 className="mb-3 text-sm font-semibold text-gray-500">
              アプリ情報
            </h2>
            <ul className="divide-y divide-gray-100 rounded-xl bg-card shadow-sm">
              <li>
                <Link
                  href="/privacy"
                  data-testid="settings-privacy-link"
                  className={cn(
                    "flex items-center justify-between p-4",
                    "transition-colors hover:bg-gray-50"
                  )}
                >
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gray-100 text-gray-600">
                      <Shield className="h-5 w-5" />
                    </div>
                    <p className="font-semibold text-gray-900">
                      プライバシーポリシー
                    </p>
                  </div>
                  <ChevronRight className="h-5 w-5 text-gray-400" />
                </Link>
              </li>
              <li>
                <Link
                  href="/terms"
                  data-testid="settings-terms-link"
                  className={cn(
                    "flex items-center justify-between p-4",
                    "transition-colors hover:bg-gray-50"
                  )}
                >
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gray-100 text-gray-600">
                      <FileText className="h-5 w-5" />
                    </div>
                    <p className="font-semibold text-gray-900">
                      利用規約
                    </p>
                  </div>
                  <ChevronRight className="h-5 w-5 text-gray-400" />
                </Link>
              </li>
              <li className="p-4">
                <p className="text-sm text-gray-600">
                  買い物メモ {appVersionLabel()}
                </p>
              </li>
            </ul>
          </section>
        </div>
      </PageContainer>

      {logoutFlow.dialogs}
    </AppLayout>
  )
}
