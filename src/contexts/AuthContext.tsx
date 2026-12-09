"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react"
import { authClient } from "@/infrastructure/auth/client"
import { loginUrl } from "@/lib/auth/callbackUrl"
import { clearLastKnownUser, readOfflineUser, saveLastKnownUser } from "@/lib/auth/lastKnownUser"
import { isLocalFirstEnabled } from "@/lib/featureFlags"
import { clearLoginScopedState, ensureGuestDataMigrated } from "@/lib/db/guestData"

export interface User {
  id: string
  name: string
  email: string
  avatarUrl?: string
}

/**
 * "offline"（#62 O9 の D1）: フラグが true で、セッションの取得が 401 以外のエラー（通信のエラー・5xx）になり、
 * 30 日以内に確かめた lastKnownUser があるとき。user は lastKnownUser で、ログイン中として扱う
 */
export type AuthStatus = "authenticated" | "unauthenticated" | "loading" | "offline"

interface AuthContextType {
  user: User | null
  status: AuthStatus
  isLoading: boolean
  /**
   * セッションの有無が確かか（正常な応答か 401）。通信のエラー（ページを離れるときに切れた通信・オフライン）や
   * サーバーのエラーでは false。false の間は、画面はゲストとして出すが、ログイン中だけの状態
   * （選んでいたグループ・merge 済みの印）は消さない
   */
  sessionKnown: boolean
  /** 今のセッションを作った時刻（#61 A5。ボトムシートを出すかの判定だけに使う。追加・削除の可否はサーバーが決める） */
  sessionCreatedAt: Date | null
  /** ログイン画面へ移る（今いる画面を戻り先にする） */
  login: () => Promise<void>
  logout: () => Promise<void>
  /** この端末を含む、すべての端末のセッションを無効にする（#61 A4） */
  logoutAllDevices: () => Promise<void>
  /** セッションを取り直す（表示名を保存した後に、user.name を新しい値にする。#61 A4） */
  refresh: () => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

/**
 * ログインの状態（#61 A3a 4.1。design の D5）
 *
 * Better Auth のクライアントの useSession を包む。tRPC の Context と useAuth() の使い方は変えない
 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { data, isPending, error, refetch } = authClient.useSession()

  const sessionId = data?.user?.id
  const sessionName = data?.user?.name ?? ""
  const sessionEmail = data?.user?.email ?? ""
  const sessionImage = data?.user?.image ?? undefined
  // 描画のたびに新しいオブジェクトにしない（user を依存にした effect が毎回走らないように）
  const sessionUser = useMemo<User | null>(
    () =>
      sessionId ? { id: sessionId, name: sessionName, email: sessionEmail, avatarUrl: sessionImage } : null,
    [sessionId, sessionName, sessionEmail, sessionImage]
  )
  const errorStatus = (error as { status?: number } | null | undefined)?.status
  const failedNotUnauthorized = !isPending && !sessionUser && !!error && errorStatus !== 401

  // "offline" で表示しているユーザー（D1）。前の状態が "offline" なら、取り直しの途中（isPending）も保つ。
  // 前の描画の結果を覚えておくため state にし、描画の中で更新する（React の「前の props から state を決める」形）
  const [offlineUser, setOfflineUser] = useState<User | null>(null)
  let heldUser: User | null = null
  if (!sessionUser) {
    if (isPending) {
      heldUser = offlineUser
    } else if (failedNotUnauthorized && isLocalFirstEnabled()) {
      if (offlineUser) {
        heldUser = offlineUser
      } else {
        const stored = readOfflineUser()
        heldUser = stored ? { id: stored.id, name: stored.name, email: stored.email } : null
      }
    }
  }
  if (heldUser !== offlineUser) setOfflineUser(heldUser)

  const user: User | null = sessionUser ?? heldUser
  const rawCreatedAt = (data?.session as { createdAt?: Date | string } | undefined)?.createdAt
  const sessionCreatedAt = sessionUser && rawCreatedAt ? new Date(rawCreatedAt) : null
  const status: AuthStatus = sessionUser
    ? "authenticated"
    : heldUser
      ? "offline"
      : isPending
        ? "loading"
        : "unauthenticated"
  // 401 以外のエラー（通信のエラー・ページを離れるときに切れた通信・サーバーのエラー）でセッションがないときは、
  // ログインしているかわからない。画面はゲストとして出す（オフラインでもゲストの DB で表示できるように）が、
  // ログイン中だけの状態は消さない。ログイン中の取り直しのエラーでは、Better Auth が前のセッションを残すので authenticated のまま
  // "offline" も「わからない」のまま（D1）
  const sessionKnown = !isPending && (!!sessionUser || !error || errorStatus === 401)

  // ログイン中だと確かめたら、lastKnownUser を保存する（フラグに関わらず。取り直しのたびに verifiedAt を書き直す。D1）
  useEffect(() => {
    if (!data?.user?.id) return
    saveLastKnownUser({ id: data.user.id, name: data.user.name ?? "", email: data.user.email ?? "" })
  }, [data])

  // "offline" の間は、オンラインに戻ったとき・前面に戻ったときにセッションを取り直す（D1）
  useEffect(() => {
    if (status !== "offline") return
    const retry = () => {
      void refetch()
    }
    const handleVisibility = () => {
      if (document.visibilityState === "visible") retry()
    }
    window.addEventListener("online", retry)
    document.addEventListener("visibilitychange", handleVisibility)
    return () => {
      window.removeEventListener("online", retry)
      document.removeEventListener("visibilitychange", handleVisibility)
    }
  }, [status, refetch])

  const login = useCallback(async () => {
    window.location.assign(loginUrl(`${window.location.pathname}${window.location.search}`))
  }, [])

  const logoutAllDevices = useCallback(async () => {
    // 今の logout と同じく、ログイン中だけの状態を消してから、すべてのセッションを無効にする
    // authClient はエラーで例外を投げず { error } を返すので、結果を見る。失敗したらホームに移らず例外にし、画面で知らせる
    // （端末をなくしたときに使う操作なので、黙って失敗させない）
    if (await ensureGuestDataMigrated()) clearLoginScopedState()
    const result = await authClient.revokeSessions()
    if (result?.error) throw new Error(`すべての端末からのログアウトに失敗しました: ${result.error.status ?? ""}`)
    // 段階の間の develop で、前の人が "offline" で出ないように（design の「段階の間の develop」）
    clearLastKnownUser()
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign("/")
  }, [])

  const refresh = useCallback(async () => {
    await refetch()
  }, [refetch])

  const logout = useCallback(async () => {
    // ログイン中だけの状態（merge 済みの印・選んでいたグループ）を消してからログアウトする。
    // ゲストのデータは merge が全部成功したときに空になっているので、ログアウト後は空のゲストになる
    // 以前の印は移行の判定に使うので、移行が終わってから消す（失敗したら残し、次の読み込みでやり直す）
    if (await ensureGuestDataMigrated()) clearLoginScopedState()
    const result = await authClient.signOut()
    // ログアウトが成功したら lastKnownUser を消す（前の人が "offline" で出ないように。design の「段階の間の develop」）
    if (!(result as { error?: unknown } | undefined)?.error) clearLastKnownUser()
    // 画面の状態（React Query のキャッシュなど）を残さないよう、ホームを読み込み直す（router.push では残る）
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign("/")
  }, [])

  return (
    <AuthContext.Provider
      value={{
        user,
        status,
        isLoading: status === "loading",
        sessionKnown,
        sessionCreatedAt,
        login,
        logout,
        logoutAllDevices,
        refresh,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider")
  }
  return context
}
