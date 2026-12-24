"use client"

import { useMemo } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { inferRouterInputs } from "@trpc/server"
import { trpc } from "@/infrastructure/trpc/client"
import type { AppRouter } from "@/infrastructure/trpc/routers"

type Inputs = inferRouterInputs<AppRouter>["mcpTokens"]

/** 利用者ごとに分ける（読み込み直さずに利用者が替わっても、前の人の一覧を出さないように） */
const tokensKey = (userId: string | null) => ["mcpTokens", userId] as const

/** 外部のエージェントのトークンの一覧（#304）。最後に使った日時が出るので、設定を開くたびに読み直す */
export function useMcpTokens(userId: string | null) {
  const { client } = trpc.useUtils()
  return useQuery({
    queryKey: tokensKey(userId),
    queryFn: async () => {
      const { serverOn, tokens } = await client.mcpTokens.list.query({ expectedUserId: userId ?? undefined })
      const now = Date.now()
      return { serverOn, tokens: tokens.map((token) => ({ ...token, isExpired: token.expiresAt.getTime() <= now })) }
    },
    enabled: userId !== null,
    staleTime: 0,
    refetchOnWindowFocus: true,
  })
}

export type McpTokenList = NonNullable<ReturnType<typeof useMcpTokens>["data"]>
export type McpTokenItem = McpTokenList["tokens"][number]

/** 発行と取り消し。useMutation は使わない（入力の authKey が React Query のキャッシュに残るため）。変えた後は一覧を読み直す */
export function useMcpTokensApi(userId: string) {
  const { client } = trpc.useUtils()
  const queryClient = useQueryClient()
  return useMemo(() => {
    const { mcpTokens } = client
    const expectedUserId = userId
    const thenRefresh = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await work
      } finally {
        void queryClient.invalidateQueries({ queryKey: tokensKey(userId) })
      }
    }
    return {
      issue: (input: Inputs["issue"]) => thenRefresh(mcpTokens.issue.mutate({ ...input, expectedUserId })),
      revoke: (id: string) => thenRefresh(mcpTokens.revoke.mutate({ id, expectedUserId })),
      revokeAll: () => thenRefresh(mcpTokens.revokeAll.mutate({ expectedUserId })),
      /** そのトークンがサーバーにあるか（発行の応答だけが届かなかったとき） */
      has: async (id: string) =>
        (await mcpTokens.list.query({ expectedUserId })).tokens.some((token) => token.id === id),
    }
  }, [client, queryClient, userId])
}

export type McpTokensApi = ReturnType<typeof useMcpTokensApi>
