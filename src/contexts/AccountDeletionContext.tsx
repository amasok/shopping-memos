"use client"

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { DELETION_MESSAGES } from "@/components/features/account/messages"
import { serverErrorCode } from "@/components/features/e2ee/useE2eeApi"
import { useAuth } from "@/contexts/AuthContext"
import { useSync } from "@/contexts/SyncContext"
import { useToast } from "@/contexts/ToastContext"
import { useConnectivity } from "@/hooks/useConnectivity"
import { trpc } from "@/infrastructure/trpc/client"
import type { GroupChoice } from "@/shared/schemas/accountDeletion"
import { SESSION_USER_CHANGED } from "@/shared/schemas/e2ee"

/** 前に出たときに読み直す、前回からの間隔 */
const STATUS_STALE_MS = 30_000

/** 退会のクエリのキー。利用者ごとに分ける（読み込み直さずに利用者が替わっても、前の人の答えを使わないように） */
export const accountDeletionKey = (userId: string | null, ...rest: string[]) =>
  ["accountDeletion", userId, ...rest] as const

interface AccountDeletionValue {
  /** 今の申し込み。なければ null、読めていなければ undefined */
  status: { executeAfter: Date } | null | undefined
  /** 最初の読み込みの途中か */
  isLoading: boolean
  /** 最後に読んだ時刻（期限を過ぎたかの判定に使う） */
  checkedAt: number
  /** 申し込みがあり、今サーバーに取り消しを送れる（オフライン・セッション切れでは false） */
  isBannerShown: boolean
  isCancelling: boolean
  /** 最後の取り消しに失敗したか */
  isCancelFailed: boolean
  /** 申し込む。断られたら例外。成否に関わらず、退会のクエリをすべて読み直す */
  request: (input: { choices: GroupChoice[]; confirmedKeyLossGroupIds: string[] }) => Promise<void>
  /** 取り消す。取り消せたらトーストで知らせ、失敗は isCancelFailed で返す（トーストは全画面のダイアログの後ろに隠れるため） */
  cancel: () => Promise<void>
}

const AccountDeletionContext = createContext<AccountDeletionValue | null>(null)

/**
 * 退会の申し込みの状態と、申し込み・取り消し（#360）。
 * 上の知らせはヘッダーごとに描かれるので、状態と送信の途中かどうかはここで 1 つだけ持つ
 */
export function AccountDeletionProvider({ children }: { children: ReactNode }) {
  const { user, status: authStatus, refresh } = useAuth()
  const { sessionExpired } = useSync()
  const { isOffline } = useConnectivity()
  const { showToast } = useToast()
  const { client } = trpc.useUtils()
  const queryClient = useQueryClient()
  const userId = user?.id ?? null
  const canAsk = userId !== null && authStatus === "authenticated" && !isOffline && !sessionExpired

  const { data, isLoading, dataUpdatedAt } = useQuery({
    queryKey: accountDeletionKey(userId, "status"),
    queryFn: () => client.accountDeletion.status.query(),
    enabled: canAsk,
    // ほかの端末での申し込みと取り消しに気づけるように
    staleTime: STATUS_STALE_MS,
    refetchOnWindowFocus: true,
  })

  /** サーバーを変えて、結果を画面に映す。toStatus は、変えた後の申し込みの状態 */
  const change = useCallback(
    async <T,>(send: (expectedUserId: string) => Promise<T>, toStatus: (result: T) => { executeAfter: Date } | null) => {
      if (userId === null) return
      const statusKey = accountDeletionKey(userId, "status")
      try {
        const result = await send(userId)
        // 変える前に始まった読み込みの答えで、上書きさせない
        await queryClient.cancelQueries({ queryKey: statusKey })
        queryClient.setQueryData(statusKey, toStatus(result))
      } catch (error) {
        // 別のタブで利用者が替わっていた。画面のほうを今の利用者に合わせる
        if (serverErrorCode(error) === SESSION_USER_CHANGED) void refresh()
        throw error
      } finally {
        void queryClient.invalidateQueries({ queryKey: accountDeletionKey(userId) })
      }
    },
    [userId, queryClient, refresh]
  )

  const request = useCallback<AccountDeletionValue["request"]>(
    (input) =>
      change(
        (expectedUserId) => client.accountDeletion.request.mutate({ ...input, expectedUserId }),
        ({ executeAfter }) => ({ executeAfter })
      ),
    [change, client]
  )

  const cancelling = useRef(false)
  const [isCancelling, setIsCancelling] = useState(false)
  /** 最後の取り消しに失敗した利用者（替わった後の人には出さない） */
  const [failedUserId, setFailedUserId] = useState<string | null>(null)
  const isCancelFailed = failedUserId !== null && failedUserId === userId
  const cancel = useCallback(async () => {
    if (cancelling.current) return
    cancelling.current = true
    setIsCancelling(true)
    setFailedUserId(null)
    try {
      await change(
        (expectedUserId) => client.accountDeletion.cancel.mutate({ expectedUserId }),
        () => null
      )
      showToast({ message: DELETION_MESSAGES.cancelled })
    } catch {
      setFailedUserId(userId)
    } finally {
      cancelling.current = false
      setIsCancelling(false)
    }
  }, [change, client, showToast, userId])

  const value = useMemo<AccountDeletionValue>(
    () => ({
      status: data,
      isLoading,
      checkedAt: dataUpdatedAt,
      isBannerShown: canAsk && !!data,
      isCancelling,
      isCancelFailed,
      request,
      cancel,
    }),
    [data, isLoading, dataUpdatedAt, canAsk, isCancelling, isCancelFailed, request, cancel]
  )
  return <AccountDeletionContext.Provider value={value}>{children}</AccountDeletionContext.Provider>
}

/** Provider の外（ヘッダーだけの単体のテストなど）では null */
export function useAccountDeletion(): AccountDeletionValue | null {
  return useContext(AccountDeletionContext)
}
