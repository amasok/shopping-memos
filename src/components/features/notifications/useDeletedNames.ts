"use client"

import { useEffect, useState } from "react"
import { useSync } from "@/contexts/SyncContext"
import type { GroupKeyView } from "@/modules/e2ee/application/client/groupKeyring"
import { decryptValue } from "@/modules/e2ee/domain/crypto"
import { deletedNamesCell } from "@/modules/e2ee/domain/encryptedColumns"
import type { AgentActivity, DeletedNames } from "@/modules/notifications/domain/agentActivity"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import { z } from "@/shared/schemas/z"

const namesSchema = z.array(z.string())

type OpeningView = Pick<GroupKeyView, "isMember" | "keyOf">

/**
 * エージェントが 1 回に消した商品の名前を、グループの鍵で開く（#428）。
 * 鍵を待っている・抜けた・解けない・形が違うなら、名前を出さないように空にする
 */
export async function openDeletedNames(
  view: OpeningView,
  groupId: string,
  { id, value }: Pick<DeletedNames, "id" | "value">
): Promise<string[]> {
  const envelope = parseE1Envelope(value)
  // 抜けた直後は、端末に前の鍵が残っていることがある
  const key = envelope?.scope === "group" && view.isMember(groupId) ? view.keyOf(groupId, envelope.keyId) : null
  if (!key) return []
  try {
    return namesSchema.parse(JSON.parse(await decryptValue(key, deletedNamesCell(id), value)))
  } catch {
    return []
  }
}

interface NoticeSource {
  groupId: string | null
  /** 前の版のサーバーの応答には、ない */
  activities?: AgentActivity[] | null
}

const NOTHING_OPENED: ReadonlyMap<string, readonly string[]> = new Map()

/** お知らせの、消した商品の名前（暗号文 → 名前）。鍵や利用者が替わったら、前に開いた名前は捨てる */
export function useDeletedNames(notices: readonly NoticeSource[] | undefined): ReadonlyMap<string, readonly string[]> {
  const { groupKeys } = useSync()
  const [opened, setOpened] = useState({ by: groupKeys, names: NOTHING_OPENED })
  if (opened.by !== groupKeys) setOpened({ by: groupKeys, names: NOTHING_OPENED })

  useEffect(() => {
    if (!groupKeys || !notices) return
    const targets = notices.flatMap(({ groupId, activities }) =>
      groupId === null ? [] : (activities ?? []).flatMap(({ deleted }) => deleted.map((each) => ({ groupId, each })))
    )
    if (targets.length === 0) return
    let isStale = false
    void Promise.all(
      targets.map(async ({ groupId, each }) => [each.value, await openDeletedNames(groupKeys, groupId, each)] as const)
    ).then((entries) => {
      if (!isStale) setOpened({ by: groupKeys, names: new Map(entries) })
    })
    return () => {
      isStale = true
    }
  }, [notices, groupKeys])

  return opened.by === groupKeys ? opened.names : NOTHING_OPENED
}
