"use client"

import { useMemo } from "react"
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server"
import { trpc } from "@/infrastructure/trpc/client"
import type { AppRouter } from "@/infrastructure/trpc/routers"

type Inputs = inferRouterInputs<AppRouter>["e2ee"]

/** サーバーの鍵の組（準備の前は null） */
export type KeySet = NonNullable<inferRouterOutputs<AppRouter>["e2ee"]["getKeySet"]>

/** 自分の鍵の組を読む。error のときは「まだない」と区別がつかないので、画面は何も出さない */
export function useKeySet(enabled: boolean) {
  return trpc.e2ee.getKeySet.useQuery(undefined, { enabled })
}

/**
 * 鍵の API。useMutation は使わない（入力の authKey が React Query のキャッシュに残るため）。
 * 変えた後は、鍵の組を読み直す
 */
export function useE2eeApi() {
  const utils = trpc.useUtils()
  return useMemo(() => {
    const { e2ee } = utils.client
    const thenRefresh = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await work
      } finally {
        void utils.e2ee.getKeySet.invalidate()
      }
    }
    return {
      /** キャッシュを使わずに読む */
      getKeySet: () => utils.e2ee.getKeySet.fetch(undefined, { staleTime: 0 }),
      setup: (input: Inputs["setup"]) => thenRefresh(e2ee.setup.mutate(input)),
      addWrap: (input: Inputs["addWrap"]) => thenRefresh(e2ee.addWrap.mutate(input)),
      deleteWrap: (input: Inputs["deleteWrap"]) => thenRefresh(e2ee.deleteWrap.mutate(input)),
      replaceRecovery: (input: Inputs["replaceRecovery"]) => thenRefresh(e2ee.replaceRecovery.mutate(input)),
      requestReset: (input: Inputs["requestReset"]) => thenRefresh(e2ee.requestReset.mutate(input)),
      cancelReset: (input: Inputs["cancelReset"]) => thenRefresh(e2ee.cancelReset.mutate(input)),
      executeReset: () => thenRefresh(e2ee.executeReset.mutate()),
    }
  }, [utils])
}

export type E2eeApi = ReturnType<typeof useE2eeApi>

/** サーバーが返したエラーの符号（通信の失敗など、サーバーの答えでなければ null） */
export function serverErrorCode(error: unknown): string | null {
  const candidate = error as { message?: unknown; data?: { code?: unknown } | null } | null
  if (!candidate?.data?.code) return null
  if (candidate.data.code === "TOO_MANY_REQUESTS") return "TOO_MANY_REQUESTS"
  return typeof candidate.message === "string" ? candidate.message : null
}
