"use client"

import { useMemo } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server"
import { trpc } from "@/infrastructure/trpc/client"
import type { AppRouter } from "@/infrastructure/trpc/routers"

type Inputs = inferRouterInputs<AppRouter>["e2ee"]
type GroupInputs = inferRouterInputs<AppRouter>["groupKeys"]
type InviteInputs = inferRouterInputs<AppRouter>["groupInvites"]
type AgentInputs = inferRouterInputs<AppRouter>["groupAgents"]

/** サーバーの鍵の組（準備の前は null） */
export type KeySet = NonNullable<inferRouterOutputs<AppRouter>["e2ee"]["getKeySet"]>

/** 利用者ごとに分ける（読み込み直さずに利用者が替わっても、前の人の鍵の組を使わないように） */
const keySetKey = (userId: string | null) => ["e2ee", "keySet", userId] as const

/** 自分の鍵の組を読む（userId が null なら読まない）。読めていない間は data が undefined で、「まだない」は null */
export function useKeySet(userId: string | null) {
  const { client } = trpc.useUtils()
  return useQuery({
    queryKey: keySetKey(userId),
    queryFn: () => client.e2ee.getKeySet.query({ expectedUserId: userId ?? undefined }),
    enabled: userId !== null,
    // 開いたままの画面でも、作り直しの申し込みと、ほかの端末での作り直しに気づけるように
    refetchOnWindowFocus: true,
  })
}

/**
 * 鍵の API。useMutation は使わない（入力の authKey が React Query のキャッシュに残るため）。
 * 変えた後は、鍵の組を読み直す
 */
export function useE2eeApi(userId: string | null) {
  const { client } = trpc.useUtils()
  const queryClient = useQueryClient()
  return useMemo(() => {
    const { e2ee } = client
    const queryKey = keySetKey(userId)
    const expectedUserId = userId ?? undefined
    const thenRefresh = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await work
      } finally {
        void queryClient.invalidateQueries({ queryKey })
      }
    }
    return {
      /** キャッシュを使わずに読む */
      getKeySet: async () => {
        // 前に始まった読み込みの答え（申し込みの前など）を使い回さない
        await queryClient.cancelQueries({ queryKey }, { revert: true })
        return queryClient.fetchQuery({ queryKey, queryFn: () => e2ee.getKeySet.query({ expectedUserId }), staleTime: 0 })
      },
      setup: (input: Inputs["setup"]) => thenRefresh(e2ee.setup.mutate({ ...input, expectedUserId })),
      addWrap: (input: Inputs["addWrap"]) => thenRefresh(e2ee.addWrap.mutate({ ...input, expectedUserId })),
      deleteWrap: (input: Inputs["deleteWrap"]) => thenRefresh(e2ee.deleteWrap.mutate({ ...input, expectedUserId })),
      replaceRecovery: (input: Inputs["replaceRecovery"]) =>
        thenRefresh(e2ee.replaceRecovery.mutate({ ...input, expectedUserId })),
      requestReset: (input: Inputs["requestReset"]) =>
        thenRefresh(e2ee.requestReset.mutate({ ...input, expectedUserId })),
      cancelReset: (input: Inputs["cancelReset"]) =>
        thenRefresh(e2ee.cancelReset.mutate({ ...input, expectedUserId })),
      executeReset: () => thenRefresh(e2ee.executeReset.mutate({ expectedUserId })),
      // データの暗号化と移行（e2eeSession）。別のタブで利用者が替わっていたら、サーバーが断る
      startEncryption: () => thenRefresh(e2ee.startEncryption.mutate({ expectedUserId })),
      pendingRows: (input: { limit: number }) => e2ee.pendingRows.query({ ...input, expectedUserId }),
      reencrypt: (input: Inputs["reencrypt"]) => e2ee.reencrypt.mutate({ ...input, expectedUserId }),
      completeMigration: () => thenRefresh(e2ee.completeMigration.mutate({ expectedUserId })),
      /** グループの鍵（#300）。鍵の組は変わらないので、読み直さない */
      groupKeys: {
        getState: (input: GroupInputs["getState"]) => client.groupKeys.getState.query({ ...input, expectedUserId }),
        listMyWraps: () => client.groupKeys.listMyWraps.query({ expectedUserId }),
        registerIdentity: (input: GroupInputs["registerIdentity"]) =>
          client.groupKeys.registerIdentity.mutate({ ...input, expectedUserId }),
        saveSelfWrap: (input: GroupInputs["saveSelfWrap"]) =>
          client.groupKeys.saveSelfWrap.mutate({ ...input, expectedUserId }),
        rewrapAfterReset: (input: GroupInputs["rewrapAfterReset"]) =>
          client.groupKeys.rewrapAfterReset.mutate({ ...input, expectedUserId }),
        start: (input: GroupInputs["start"]) => client.groupKeys.start.mutate({ ...input, expectedUserId }),
        rotate: (input: GroupInputs["rotate"]) => client.groupKeys.rotate.mutate({ ...input, expectedUserId }),
        pendingRows: (input: GroupInputs["pendingRows"]) =>
          client.groupKeys.pendingRows.mutate({ ...input, expectedUserId }),
        reencrypt: (input: GroupInputs["reencrypt"]) =>
          client.groupKeys.reencrypt.mutate({ ...input, expectedUserId }),
        complete: (input: GroupInputs["complete"]) => client.groupKeys.complete.mutate({ ...input, expectedUserId }),
        listReceivedInvites: () => client.groupInvites.listReceived.query({ expectedUserId }),
      },
      /** グループの招待と参加（#300）。入力に鍵を持つことの証しが入るので、ここも useMutation を使わない */
      groupInvites: {
        invite: (input: InviteInputs["invite"]) => client.groupInvites.invite.mutate({ ...input, expectedUserId }),
        list: (input: InviteInputs["list"]) => client.groupInvites.list.query({ ...input, expectedUserId }),
        cancel: (input: InviteInputs["cancel"]) => client.groupInvites.cancel.mutate({ ...input, expectedUserId }),
        requestJoin: (input: InviteInputs["requestJoin"]) =>
          client.groupInvites.requestJoin.mutate({ ...input, expectedUserId }),
        requestRekey: (input: InviteInputs["requestRekey"]) =>
          client.groupInvites.requestRekey.mutate({ ...input, expectedUserId }),
        decline: (input: InviteInputs["decline"]) => client.groupInvites.decline.mutate({ ...input, expectedUserId }),
        listRequests: (input: InviteInputs["listRequests"]) =>
          client.groupInvites.listRequests.query({ ...input, expectedUserId }),
        approve: (input: InviteInputs["approve"]) => client.groupInvites.approve.mutate({ ...input, expectedUserId }),
        reject: (input: InviteInputs["reject"]) => client.groupInvites.reject.mutate({ ...input, expectedUserId }),
        createQr: (input: InviteInputs["createQr"]) => client.groupInvites.createQr.mutate({ ...input, expectedUserId }),
        closeQr: (input: InviteInputs["closeQr"]) => client.groupInvites.closeQr.mutate({ ...input, expectedUserId }),
        openQr: (input: InviteInputs["openQr"]) => client.groupInvites.openQr.mutate({ ...input, expectedUserId }),
        joinByQr: (input: InviteInputs["joinByQr"]) => client.groupInvites.joinByQr.mutate({ ...input, expectedUserId }),
      },
      /** グループの商品を外部のエージェントに使わせる設定と許可（#428） */
      groupAgents: {
        get: (input: AgentInputs["get"]) => client.groupAgents.get.query({ ...input, expectedUserId }),
        enable: (input: AgentInputs["enable"]) => client.groupAgents.enable.mutate({ ...input, expectedUserId }),
        allow: (input: AgentInputs["allow"]) => client.groupAgents.allow.mutate({ ...input, expectedUserId }),
        disable: (input: AgentInputs["disable"]) => client.groupAgents.disable.mutate({ ...input, expectedUserId }),
        setDelete: (input: AgentInputs["setDelete"]) =>
          client.groupAgents.setDelete.mutate({ ...input, expectedUserId }),
      },
    }
  }, [client, queryClient, userId])
}

export type E2eeApi = ReturnType<typeof useE2eeApi>
