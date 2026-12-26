import type { GroupChainLink } from "../groupKeyCopy"
import { E2eeCryptoError } from "./bytes"
import { openPreviousKey, openSelfWrap, type GroupKey } from "./groupKey"
import type { DataKey } from "./kinds"

/**
 * グループの鍵の鎖の開け方（#300。design.md の D1）。通信も保存もしない。
 * 端末と、外部のエージェントの要求の間のサーバー（#428）の両方で使う
 */

/** 使い終わった生の鍵を消す */
export function wipe(keys: readonly GroupKey[]): void {
  for (const { raw } of keys) raw.fill(0)
}

/** 開けなければ null（鍵か包みが違う）。ほかの失敗はそのまま投げる */
export async function tryOpen(open: () => Promise<GroupKey>): Promise<GroupKey | null> {
  try {
    return await open()
  } catch (error) {
    if (error instanceof E2eeCryptoError) return null
    throw error
  }
}

export const newestFirst = <T extends { version: number }>(links: readonly T[]): T[] =>
  [...links].sort((a, b) => b.version - a.version)

/**
 * 本人の包みと鎖で開ける鍵を、新しい版から順にすべて開く。公開鍵で包まれたもの（sealed）は使わない。
 * サーバーは同じ版に偽の段を混ぜられるので、開けない段は飛ばし、1 つ上の版で開けた鍵を全部試す。
 * 呼んだ側が、使い終わったら wipe で消す（途中で投げるときは、ここで消す）
 */
export async function openChain(
  dataKey: DataKey,
  userId: string,
  groupId: string,
  chain: readonly GroupChainLink[]
): Promise<GroupKey[]> {
  const opened: { key: GroupKey; previousWrapped: string | null }[] = []
  try {
    for (const { keyId, version, selfWrapped, previousWrapped } of newestFirst(chain)) {
      let key: GroupKey | null = null
      if (selfWrapped) key = await tryOpen(() => openSelfWrap(dataKey, userId, { groupId, keyId, version }, selfWrapped))
      for (const above of opened) {
        if (key) break
        const wrapped = above.previousWrapped
        if (wrapped && above.key.version === version + 1) key = await tryOpen(() => openPreviousKey(above.key, { keyId, wrapped }))
      }
      if (key) opened.push({ key, previousWrapped })
    }
  } catch (error) {
    wipe(opened.map(({ key }) => key))
    throw error
  }
  return opened.map(({ key }) => key)
}
