"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { authClient } from "@/infrastructure/auth/client"
import { loginUrl } from "@/lib/auth/callbackUrl"
import {
  addPendingUserDbDeletion,
  cleanupUserDevice,
  countQueue,
  forgetPendingUserDbDeletion,
  hasResetCopy,
  lockUserDevice,
  readPendingUserDbDeletion,
  ResetCopyLeftError,
  retryPendingUserDbDeletion,
  sweepUnrecordedUserDbs,
  UnsentChangesError,
  userDbExists,
  withinUserDbTimeout,
} from "@/lib/auth/deviceCleanup"
import {
  clearLastKnownUser,
  isVerifiedAfter,
  markSessionEnded,
  readLastKnownUser,
  readOfflineUser,
  saveLastKnownUser,
} from "@/lib/auth/lastKnownUser"
import { recordSignIn } from "@/lib/auth/pageSession"
import { clearLoginScopedState, ensureGuestDataMigrated } from "@/lib/db/guestData"

export interface User {
  id: string
  name: string
  email: string
}

/**
 * "offline"（#62 O9 の D1）: セッションの取得が 401 以外のエラー（通信のエラー・5xx）になり、
 * 30 日以内に確かめた lastKnownUser があるとき。user は lastKnownUser で、ログイン中として扱う
 */
export type AuthStatus = "authenticated" | "unauthenticated" | "loading" | "offline"

export { UnsentChangesError }

export interface LogoutOptions {
  /** 送っていない変更を捨ててログアウトする（後始末でユーザー DB ごと消える） */
  discard?: boolean
  /** 作り直しの待ちのデータ（端末の写し。#299）が消えてよいと、利用者が確かめた */
  discardResetCopy?: boolean
}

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
  /**
   * ログアウトする。成功したら端末の後始末（ユーザー DB・ランタイムキャッシュ・lastKnownUser）をしてホームを読み込み直す。
   * 作り直しの待ちのデータがあり discardResetCopy が true でなければ ResetCopyLeftError、
   * 送っていない変更があり discard が true でなければ UnsentChangesError、
   * それらを 5 秒で確かめられなければ UserDbTimeoutError（#354）、サーバーのログアウトに失敗したら例外（#62 O9 の D3）
   */
  logout: (options?: LogoutOptions) => Promise<void>
  /** この端末を含む、すべての端末のセッションを無効にする（#61 A4）。確かめと後始末は logout と同じ */
  logoutAllDevices: (options?: LogoutOptions) => Promise<void>
  /**
   * セッションがないと確かめたが、前のユーザー（lastKnownUser）の送っていない変更を残したときの、そのユーザーの ID（#62 O9 の D2）。
   * ゲストの表示に「ログインの有効期限が切れました」を出す。ログイン中・offline の間は null
   */
  expiredUserId: string | null
  /** expiredUserId のユーザーの端末のデータを消して、知らせを閉じる（D2 の「消す」） */
  discardExpiredUser: () => Promise<void>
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
  // 描画のたびに新しいオブジェクトにしない（user を依存にした effect が毎回走らないように）
  const sessionUser = useMemo<User | null>(
    () => (sessionId ? { id: sessionId, name: sessionName, email: sessionEmail } : null),
    [sessionId, sessionName, sessionEmail]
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
    } else if (failedNotUnauthorized) {
      if (offlineUser) {
        heldUser = offlineUser
      } else {
        // 違うユーザーへの切り替えで消すことにした前のユーザー（pendingUserDbDeletion）は、"offline" で出さない（D2）
        const stored = readOfflineUser()
        heldUser =
          stored && !readPendingUserDbDeletion().includes(stored.id)
            ? { id: stored.id, name: stored.name, email: stored.email }
            : null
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

  // ログアウト・すべての端末からのログアウトの途中は、違うユーザー・セッション切れの判定を止める（D2。
  // signOut() のあとの unauthenticated で後始末が二重に走り、消した DB を作り直さないように）
  const loggingOut = useRef(false)
  // 違うユーザー・セッション切れの判定と後始末を、1 つずつ順に流す（同じ前のユーザーを二重に消さない）
  const cleanupChain = useRef<Promise<void>>(Promise.resolve())
  const enqueue = useCallback((task: () => Promise<void>) => {
    cleanupChain.current = cleanupChain.current
      .then(task)
      .catch((cause) => console.error("Device cleanup failed:", cause))
    return cleanupChain.current
  }, [])
  const [expiredId, setExpiredId] = useState<string | null>(null)
  // 今のセッションのユーザー（非同期の後始末の途中で、ユーザーが入れ替わったかを確かめる）
  const sessionIdRef = useRef<string | null>(null)
  useEffect(() => {
    sessionIdRef.current = sessionId ?? null
  }, [sessionId])

  // 前の起動で消せなかったユーザー DB を消し直す（lastKnownUser のユーザーの DB は除く。D3）
  useEffect(() => {
    void enqueue(() => retryPendingUserDbDeletion())
  }, [enqueue])

  // どの記録にも載っていないユーザー DB を、読み込みごとに 1 回だけ片付ける（#311）
  const hasSwept = useRef(false)
  const sweepOnce = useCallback(async (currentUserId: string | null) => {
    if (hasSwept.current) return
    hasSwept.current = true
    await sweepUnrecordedUserDbs(currentUserId, {
      abortIf: (id) => loggingOut.current || sessionIdRef.current === id,
    })
  }, [])

  // ログイン中だと確かめたら、lastKnownUser を保存する（取り直しのたびに verifiedAt を書き直す。D1）。
  // 前と違うユーザーなら、前のユーザーの端末の後始末を終えてから保存する（D2）
  useEffect(() => {
    if (!data?.user?.id) return
    const next = { id: data.user.id, name: data.user.name ?? "", email: data.user.email ?? "" }
    if (loggingOut.current) return
    const known = readLastKnownUser()
    if (!known || known.id === next.id) {
      const isSaved = saveLastKnownUser(next)
      forgetPendingUserDbDeletion(next.id)
      // 今のユーザーを記録できない端末では、ほかのタブのユーザーの DB も見分けられないので、消さない
      if (isSaved) void enqueue(() => sweepOnce(next.id))
      return
    }
    // 先に消す記録（pendingUserDbDeletion）に入れる。後始末の途中で閉じても次の起動で消し直し、
    // その間に前のユーザーが "offline" で出ることもない
    const prevId = known.id
    // 入ってきたユーザーが前に消せずに残っていたら、起動の消し直しに消されないよう、先に記録から外す（#354）
    forgetPendingUserDbDeletion(next.id)
    addPendingUserDbDeletion(prevId)
    void enqueue(async () => {
      // 前のユーザーが入り直した（ほかのタブでも。ログアウトの途中も）なら、消さない
      const abortIf = () =>
        loggingOut.current || sessionIdRef.current === prevId || isVerifiedAfter(prevId, known.verifiedAt)
      if (abortIf()) return
      await cleanupUserDevice(prevId, { abortIf, isSignedIn: true })
      if (abortIf()) return
      // 後始末のあいだに別のユーザーに替わっていたら、そのユーザーの effect に任せる
      // （オフラインでセッションがわからなくなっただけなら、新しいユーザーを保存する）
      const current = sessionIdRef.current
      if (loggingOut.current || (current !== null && current !== next.id)) return
      saveLastKnownUser(next)
      forgetPendingUserDbDeletion(next.id)
    })
  }, [data, enqueue, sweepOnce])

  // セッションがないと確かめたら（正常な応答でユーザーなし・401）、前のユーザーの端末のデータを見る（D2）。
  // 送っていない変更がなければ後始末をし、あれば残して知らせる
  useEffect(() => {
    if (status !== "unauthenticated" || !sessionKnown) return
    let cancelled = false
    void enqueue(async () => {
      if (loggingOut.current || cancelled) return
      const prev = readLastKnownUser()
      if (!prev) {
        setExpiredId(null)
        await sweepOnce(null)
        return
      }
      // ほかのタブで入り直していたら（lastKnownUser が新しくなる）、その人のデータと鍵には触れない（#354）
      const isStale = (since: number) => cancelled || loggingOut.current || isVerifiedAfter(prev.id, since)
      const exists = await userDbExists(prev.id)
      if (isStale(prev.verifiedAt)) return
      if (!exists) {
        clearLastKnownUser(prev.id)
        setExpiredId(null)
        return
      }
      // 数えられなければ（期限切れなど）、変更があるときと同じく残す。次の起動で確かめ直す（#354）
      const count = await countQueue(prev.id).catch((cause: unknown) => {
        console.error("Failed to count unsent changes:", cause)
        return null
      })
      if (isStale(prev.verifiedAt)) return
      // もう "offline" で出さない（機内モードにして開き直しても前の人のデータを見せない）。
      // 後始末を途中でやめても残るよう、先に付ける（入り直せば、確かめた時刻が入って戻る）
      markSessionEnded(prev.id)
      if (count === 0) {
        // ロックを取れなければ、待つ間にほかのタブが積んだ変更を数えずに消さないよう、次の起動で件数から確かめ直す。
        // 待つ間に入り直した人の鍵と DB も消さない（#354）
        const abortIf = () => isStale(0)
        await cleanupUserDevice(prev.id, { abortIf, ifLeft: "sessionEnded" })
        if (!abortIf()) setExpiredId(null)
      } else {
        // 変更は残すが、鍵は残さない（ログインし直して鍵を開くと、残した変更の続きから送れる。#299）
        await lockUserDevice(prev.id)
        setExpiredId(prev.id)
      }
    })
    return () => {
      cancelled = true
    }
  }, [status, sessionKnown, enqueue, sweepOnce])

  // ログイン中・offline の間は、前のユーザーのセッション切れの知らせを出さない
  const expiredUserId = status === "unauthenticated" ? expiredId : null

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

  const refresh = useCallback(async () => {
    await refetch()
  }, [refetch])

  const userId = user?.id ?? null
  useEffect(() => {
    if (userId !== null) recordSignIn(userId)
  }, [userId])

  /**
   * ログアウトとすべての端末からのログアウトの共通の流れ（D3）。
   * キューの確かめ → loggingOut → ログイン中だけの状態の消去 → サーバー → 端末の後始末 → ホームを読み込み直す
   */
  const signOutWith = useCallback(
    async (
      serverSignOut: () => Promise<unknown>,
      failure: string,
      { discard = false, discardResetCopy = false }: LogoutOptions = {}
    ) => {
      // 期限までに確かめられなければ UserDbTimeoutError で止まる（まだ何も変えていない。#354）
      if (userId && !discardResetCopy && (await withinUserDbTimeout(hasResetCopy(userId)))) throw new ResetCopyLeftError()
      if (userId && !discard) {
        const count = await countQueue(userId)
        if (count > 0) throw new UnsentChangesError(count)
      }
      loggingOut.current = true
      try {
        // ログイン中だけの状態（merge 済みの印・選んでいたグループ）を消してからログアウトする。
        // 以前の印は移行の判定に使うので、移行が終わってから消す（失敗したら残し、次の読み込みでやり直す）
        if (await ensureGuestDataMigrated()) clearLoginScopedState()
        // authClient はエラーで例外を投げず { error } を返すので、結果を見る。失敗したら後始末をせず、ホームに移らず例外にする
        const result = (await serverSignOut()) as { error?: { status?: number } | null } | undefined
        if (result?.error) throw new Error(`${failure}: ${result.error.status ?? ""}`)
      } catch (cause) {
        loggingOut.current = false
        throw cause
      }
      // 後始末を待ってから移る（途中で閉じても、lastKnownUser が残るので次の起動でセッション切れとして片付く）
      try {
        if (userId) {
          // 待つ間にほかのタブで入り直したら消さない。lastKnownUser が残るので、入り直しでなければ次の起動でセッション切れとして片付く
          const since = readLastKnownUser()?.verifiedAt ?? 0
          const abortIf = () => isVerifiedAfter(userId, since)
          await cleanupUserDevice(userId, { discardResetCopy, abortIf, ifLeft: discard ? "delete" : "recount" })
        } else clearLastKnownUser()
      } catch (cause) {
        // サーバーではログアウトしたが、端末の後始末に失敗した。次の起動で消し直す記録を残し、判定を止めたままにしない
        if (userId) {
          addPendingUserDbDeletion(userId, { recheck: !discard })
          // lastKnownUser の ID は次の起動の消し直しから外れるので、ここで消しておく
          clearLastKnownUser(userId)
        }
        loggingOut.current = false
        throw cause
      }
      // 画面の状態（React Query のキャッシュなど）を残さないよう、ホームを読み込み直す（router.push では残る）
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign("/")
    },
    [userId]
  )

  const logout = useCallback(
    (options?: LogoutOptions) => signOutWith(() => authClient.signOut(), "ログアウトに失敗しました", options),
    [signOutWith]
  )

  // 端末をなくしたときに使う操作なので、黙って失敗させない（#61 A4）
  const logoutAllDevices = useCallback(
    (options?: LogoutOptions) =>
      signOutWith(() => authClient.revokeSessions(), "すべての端末からのログアウトに失敗しました", options),
    [signOutWith]
  )

  const discardExpiredUser = useCallback(async () => {
    const id = expiredId
    if (!id) return
    // その人が入り直していたら（ほかのタブでも）、消さない。知らせを出している間の verifiedAt は 0（#354）
    const abortIf = () => loggingOut.current || sessionIdRef.current === id || isVerifiedAfter(id, 0)
    await enqueue(() => cleanupUserDevice(id, { abortIf, discardUnsent: true }))
    setExpiredId(null)
  }, [expiredId, enqueue])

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
        expiredUserId,
        discardExpiredUser,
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
