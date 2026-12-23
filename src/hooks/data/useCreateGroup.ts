"use client"

import { useCallback, useRef } from "react"
import { useAuth } from "@/contexts/AuthContext"
import { useSync } from "@/contexts/SyncContext"
import { trpc } from "@/infrastructure/trpc/client"
import { codeOf } from "@/modules/e2ee/application/client/groupHandover"
import { createNewGroup, type NewEncryptedGroup } from "@/modules/e2ee/application/client/newGroup"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"

/** まだ暗号化したグループを作れない（スイッチが off か、本人の準備がまだ）。今までどおり平文のグループを作る */
const PLAIN_ONLY = new Set<string | null>([
  E2EE_ERRORS.groupEncryptionOff,
  E2EE_ERRORS.groupNotReady,
  E2EE_ERRORS.identityMissing,
])

/**
 * グループを作る（#300 の 2.5）。準備の済んだ端末なら、最初から暗号化したグループにする。
 * useMutation は使わない（入力の本人の値が React Query のキャッシュに残るため）
 */
export function useCreateGroup(): (name: string) => Promise<void> {
  const { client } = trpc.useUtils()
  const { user } = useAuth()
  const { groupKeyring } = useSync()
  const userId = user?.id
  /** 送ったが、作れたか分からない入力。同じ名前で送り直すときに使い、同じグループを 2 つ作らない */
  const uncertain = useRef<{ userId: string; name: string; keyVersion: number; input: NewEncryptedGroup } | null>(null)

  return useCallback(
    async (name) => {
      const own = userId ? deviceKeys.currentKey(userId) : null
      // 個人の鍵が替わったら（作り直し）、前の鍵で包んだ入力は使わない
      if (own && uncertain.current && uncertain.current.keyVersion !== own.version) uncertain.current = null
      const kept = uncertain.current
      let input = kept && kept.userId === userId && kept.name === name ? kept.input : null
      let keyVersion = kept?.keyVersion ?? 0
      if (!input && userId && own && groupKeyring) {
        const identity = await groupKeyring.openOwnIdentity()
        input = identity && (await createNewGroup(userId, own, identity, name))
        keyVersion = own.version
      }
      if (input && userId) {
        uncertain.current = { userId, name, keyVersion, input }
        try {
          await client.identity.createGroup.mutate(input)
          uncertain.current = null
          // 自分の鍵を受け取る。できなくても作成は済んでいて、次の同期で受け取る
          await groupKeyring?.refresh([input.encryption.groupId]).catch(() => {})
          return
        } catch (error) {
          const code = codeOf(error)
          // サーバーが断ったと分かったものだけを捨てる（通信の失敗では、作れているかもしれない）
          if (code?.startsWith("E2EE_")) uncertain.current = null
          if (!PLAIN_ONLY.has(code)) throw error
        }
      }
      await client.identity.createGroup.mutate({ name })
    },
    [client, groupKeyring, userId]
  )
}
