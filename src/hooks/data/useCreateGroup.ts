"use client"

import { useCallback, useRef } from "react"
import { useAuth } from "@/contexts/AuthContext"
import { useSync } from "@/contexts/SyncContext"
import { trpc } from "@/infrastructure/trpc/client"
import { serverErrorCode } from "@/lib/trpcError"
import { IdentityNotReadyError } from "@/modules/e2ee/application/client/groupInvites"
import { createNewGroup, GroupCreationWaitError } from "@/modules/e2ee/application/client/newGroup"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { CreateGroupInput } from "@/shared/schemas/group"

/** 今の公開鍵の登録では作れない（登録がまだか、ほかの端末で替わった） */
const IDENTITY_REFUSALS = new Set<string | null>([
  E2EE_ERRORS.identityMissing,
  E2EE_ERRORS.identityChanged,
  E2EE_ERRORS.identityProofInvalid,
])

/**
 * グループを、最初から暗号化して作る（#300・#438）。useMutation は使わない（入力の本人の値が React Query のキャッシュに残るため）
 *
 * まだ作れないときは、平文に落とさず、理由の例外を投げる: 公開鍵の登録が要るなら IdentityNotReadyError、
 * 待てば作れるようになるなら GroupCreationWaitError
 */
export function useCreateGroup(): (name: string) => Promise<void> {
  const { client } = trpc.useUtils()
  const { user } = useAuth()
  const { groupKeyring, sync } = useSync()
  const userId = user?.id
  /** 送ったが、作れたか分からない入力。同じ名前で送り直すときに使い、同じグループを 2 つ作らない */
  const uncertain = useRef<{ userId: string; name: string; keyVersion: number; input: CreateGroupInput } | null>(null)

  /** 送る入力。作れたか分からないものがあれば、鍵が閉じていても、それを送り直す */
  const prepare = useCallback(
    async (name: string): Promise<CreateGroupInput> => {
      const own = userId ? deviceKeys.currentKey(userId) : null
      // 個人の鍵が替わったら（作り直し）、前の鍵で包んだ入力は使わない
      if (own && uncertain.current && uncertain.current.keyVersion !== own.version) uncertain.current = null
      const kept = uncertain.current
      if (kept && kept.userId === userId && kept.name === name) return kept.input
      if (!userId || !own || !groupKeyring) throw new GroupCreationWaitError("keys")
      const identity = await groupKeyring.openOwnIdentity()
      if (!identity) {
        // 確かめている間に鍵が閉じたなら、登録がまだとは言えない
        throw deviceKeys.currentKey(userId) ? new IdentityNotReadyError() : new GroupCreationWaitError("keys")
      }
      const input = await createNewGroup(userId, own, identity, name)
      uncertain.current = { userId, name, keyVersion: own.version, input }
      return input
    },
    [groupKeyring, userId]
  )

  return useCallback(
    async (name) => {
      for (let isRetry = false; ; isRetry = true) {
        const input = await prepare(name)
        try {
          await client.identity.createGroup.mutate(input)
          uncertain.current = null
          // 自分の鍵を受け取る。できなくても作成は済んでいて、次の同期で受け取る
          await groupKeyring?.refresh([input.encryption.groupId]).catch(() => {})
          return
        } catch (error) {
          const code = serverErrorCode(error)
          // サーバーが断ったと分かったものだけを捨てる（通信の失敗では、作れているかもしれない）
          if (code?.startsWith("E2EE_")) uncertain.current = null
          if (IDENTITY_REFUSALS.has(code)) throw new IdentityNotReadyError()
          if (code !== E2EE_ERRORS.groupNotReady) throw error
          if (isRetry) throw new GroupCreationWaitError("personalData")
        }
        // 個人のデータの移行は同期で進むので、1 回だけ同期してやり直す
        await sync().catch(() => {})
      }
    },
    [client, groupKeyring, prepare, sync]
  )
}
